import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { describe, expect, test } from "bun:test";
import { setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode, Project, TaskSummary, Viewport } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeProject, makeTaskSummary } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function captureEditorViews() {
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  const views = new Set<EditorView>();
  proto.updatePluginViews = function (this: EditorView, ...args) {
    views.add(this);
    return original.apply(this, args);
  };
  return { views, restore: () => void (proto.updatePluginViews = original) };
}

test("desktop flush and project return both wait for a pending toolbar write", async () => {
  const project = makeProject({ name: "画布" });
  const createNode = Promise.withResolvers<CanvasNode>();
  const createdNode = makeCanvasNode({
    node: { id: "node", project_id: project.id, type: "text", name: "文本 1" },
  });
  const backend = createWorkspaceBackend({
    project,
    handle: async (method) => {
      if (method === "Projects.CreateCanvasNodeAuto") return createNode.promise;
      if (method === "Assets.RegisterMediaOrigin") throw new Error("media server unavailable");
      return undefined;
    },
  });

  let returned = false;
  const view = await mountWorkspace({
    mygo: backend.mygo,
    project,
    onBack: () => void (returned = true),
  });
  try {
    await click(view.byTestID("toolbar-add"));
    await click(view.byTestID("add-text"));
    expect(backend.calls.map((entry) => entry.method)).toContain("Projects.CreateCanvasNodeAuto");

    expect(window.kurobakoFlushPending).toBeFunction();
    expect(window.kurobakoGetActiveWorkspace?.()).toMatchObject({
      project_id: project.id,
      selected_node_ids: [],
      selected_group_id: null,
      zoom: 1,
    });
    let flushed = false;
    const flush = window.kurobakoFlushPending!().then(() => void (flushed = true));
    await click(view.byTestID("back-to-projects"));
    expect(flushed).toBe(false);
    expect(returned).toBe(false);
    expect(view.byTestID<HTMLButtonElement>("back-to-projects").disabled).toBe(true);

    await act(async () => (createNode.resolve(createdNode), await flush));
    const methods = [...new Set(backend.calls.map((entry) => entry.method))]
      .filter((method) => method !== "Assets.RegisterMediaOrigin")
      .sort();
    expect(methods).toEqual([
      "Generation.GetProjectTasksSnapshot",
      "Generation.GetProvidersState",
      "Projects.CreateCanvasNodeAuto",
      "Projects.GetCanvas",
    ]);
    expect(returned).toBe(true);
    await view.unmount();
    expect(window.kurobakoFlushPending).toBeUndefined();
    expect(window.kurobakoGetActiveWorkspace).toBeUndefined();
  } finally {
    createNode.resolve(createdNode);
  }
});

test("HUD retry re-runs the canvas flush and stays failed until the text write succeeds", async () => {
  const project = makeProject({ name: "画布", node_count: 1 });
  let canvasNodes = [
    makeCanvasNode({
      node: {
        id: "node-1",
        project_id: project.id,
        type: "text",
        name: "文本 1",
        text_body: "开头",
      },
    }),
  ];
  const state = { failTextSave: true, saveAttempts: 0 };
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") return { project, nodes: structuredClone(canvasNodes) };
      if (method === "Assets.RegisterMediaOrigin") throw new Error("media server unavailable");
      if (method !== "Nodes.UpdateTextNodeBody") return undefined;
      state.saveAttempts += 1;
      if (state.failTextSave) throw new Error('kurobako_err:{"code":"node_locked"}');
      canvasNodes = canvasNodes.map((rec) =>
        rec.node.id === String(args[0])
          ? { ...rec, node: { ...rec.node, text_body: String(args[1]) } }
          : rec,
      );
      return structuredClone(canvasNodes[0]!.node);
    },
  });

  const editor = captureEditorViews();
  let returned = false;
  const view = await mountWorkspace({
    mygo: backend.mygo,
    project,
    onBack: () => void (returned = true),
  });
  try {
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "画布节点");
    await act(async () => {
      document
        .querySelector('[data-id="node-1"]')
        ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryRole("textbox")), "正文编辑器");
    const editorView = [...editor.views][0];
    if (!editorView) throw new Error("正文编辑器视图未创建");
    await act(
      async () =>
        void editorView.dispatch(
          editorView.state.tr.insertText("新正文", editorView.state.doc.content.size - 1),
        ),
    );

    await click(view.byTestID("back-to-projects"));
    const saveStatus = () => view.queryTestID("save-status")?.getAttribute("data-state") ?? null;
    await waitFor(() => saveStatus() === "error", "保存失败状态");
    expect(document.querySelector(".canvas-error")?.textContent).toContain("节点存在未结束的生成任务");
    const attemptsAfterFailure = state.saveAttempts;
    expect(attemptsAfterFailure).toBeGreaterThan(0);
    expect(returned).toBe(false);

    await click(view.byTestID("retry-save"));
    await waitFor(() => state.saveAttempts > attemptsAfterFailure, "重试重新排空画布");
    expect(saveStatus()).toBe("error");
    expect(returned).toBe(false);

    state.failTextSave = false;
    await click(view.byTestID("retry-save"));
    await waitFor(() => saveStatus() === "saved", "完整路径成功后恢复已保存");
    expect(document.querySelector(".canvas-error")).toBeNull();
    expect(state.saveAttempts).toBeGreaterThan(attemptsAfterFailure);
    expect(returned).toBe(false);
  } finally {
    editor.restore();
  }
});

test("workspace project name blur saves, retries on error, and syncs external project updates when clean", async () => {
  let latestProject = makeProject({ name: "画布" });
  let failRename = true;
  const renames: string[] = [];
  const backend = createWorkspaceBackend({
    project: latestProject,
    handle: async (method, args) => {
      if (method === "Projects.GetProject") return structuredClone(latestProject);
      if (method === "Projects.RenameProject") {
        const nextName = String(args[1]);
        renames.push(nextName);
        if (failRename) throw new Error("磁盘已满");
        latestProject = { ...latestProject, name: nextName.trim() };
        return structuredClone(latestProject);
      }
      return undefined;
    },
  });

  const view = await mountWorkspace({ mygo: backend.mygo, project: latestProject });
  const nameInput = view.byTestID<HTMLInputElement>("project-name");
  const saveStatus = () => view.byTestID("save-status").getAttribute("data-state");

  await setInput(nameInput, "  重命名失败  ");
  await act(async () => nameInput.blur());
  await waitFor(() => saveStatus() === "error", "名称保存失败");
  await act(async () => {
    await expect(window.kurobakoFlushPending!()).rejects.toThrow("项目仍有未保存的变更");
  });

  failRename = false;
  await click(view.byTestID("retry-save"));
  await waitFor(() => saveStatus() === "saved", "名称重试成功");
  expect(nameInput.value).toBe("重命名失败");
  expect(renames).toEqual(["  重命名失败  ", "  重命名失败  ", "  重命名失败  "]);

  latestProject = {
    ...latestProject,
    name: "外部更新项目名",
    viewport: { x: 18, y: 24, zoom: 1.25 },
  };
  await act(async () => {
    backend.emit("resourceChanged", {
      resource: "project",
      id: latestProject.id,
      kind: "updated",
      revision: 1,
    });
  });
  await waitFor(() => nameInput.value === "外部更新项目名", "外部名称同步");
  expect(view.byTestID("workspace").dataset.viewportZoom).toBe("1.2500");
});

test("concurrent flushNow calls share one save loop without looping infinitely", async () => {
  let latestProject = makeProject({ name: "原名称" });
  const renameGate = Promise.withResolvers<Project>();
  let renameCount = 0;
  const backend = createWorkspaceBackend({
    project: latestProject,
    handle: async (method, args) => {
      if (method === "Projects.RenameProject") {
        renameCount += 1;
        latestProject = { ...latestProject, name: String(args[1]).trim() };
        return renameGate.promise;
      }
      return undefined;
    },
  });

  let returned = false;
  const view = await mountWorkspace({
    mygo: backend.mygo,
    project: latestProject,
    onBack: () => void (returned = true),
  });
  try {
    const nameInput = view.byTestID<HTMLInputElement>("project-name");
    await setInput(nameInput, "新名称");

    await act(async () => {
      nameInput.focus();
      nameInput.blur();
    });
    await waitFor(() => renameCount === 1, "rename started");

    // 在首笔保存尚未落盘时并发触发退出冲刷与返回项目列表，二者必须共享同一循环而不死循环重跑
    let quitFlushed = false;
    const quitPromise = window.kurobakoFlushPending!().then(() => void (quitFlushed = true));
    await click(view.byTestID("back-to-projects"));
    expect(quitFlushed).toBe(false);
    expect(returned).toBe(false);

    await act(async () => {
      renameGate.resolve(structuredClone(latestProject));
      await quitPromise;
    });
    await flushMicrotasks(3);

    expect(renameCount).toBe(1);
    expect(quitFlushed).toBe(true);
    expect(returned).toBe(true);
  } finally {
    renameGate.resolve(structuredClone(latestProject));
  }
});

test("no-op save after reverting title reconciles skipped external project updates immediately", async () => {
  let latestProject = makeProject({
    name: "画布",
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  let renameCalls = 0;
  const backend = createWorkspaceBackend({
    project: latestProject,
    handle: async (method) => {
      if (method === "Projects.GetProject") return structuredClone(latestProject);
      if (method === "Projects.RenameProject") {
        renameCalls += 1;
        return structuredClone(latestProject);
      }
      return undefined;
    },
  });

  const view = await mountWorkspace({ mygo: backend.mygo, project: latestProject });
  const nameInput = view.byTestID<HTMLInputElement>("project-name");

  // 1) 本地编辑进入防抖，使期间到达的外部更新被暂缓
  await setInput(nameInput, "临时标题");
  latestProject = {
    ...latestProject,
    name: "外部同步标题",
    viewport: { x: 42, y: 84, zoom: 1.5 },
  };
  await act(async () => {
    backend.emit("resourceChanged", {
      resource: "project",
      id: latestProject.id,
      kind: "updated",
      revision: 1,
    });
  });
  await waitFor(
    () => backend.calls.some((entry) => entry.method === "Projects.GetProject"),
    "拉取外部项目快照",
  );
  // 本地仍处于待保存状态，外部快照暂不覆盖输入
  expect(nameInput.value).toBe("临时标题");

  // 2) 用户改回原标题并失焦触发空保存，结束后必须立即对账应用被跳过的外部标题与视口
  await setInput(nameInput, "画布");
  await act(async () => {
    nameInput.blur();
  });
  await waitFor(() => nameInput.value === "外部同步标题", "空保存后对账外部标题");
  expect(renameCalls).toBe(0);
  expect(view.byTestID("workspace").dataset.viewportX).toBe("42.0000");
  expect(view.byTestID("workspace").dataset.viewportY).toBe("84.0000");
  expect(view.byTestID("workspace").dataset.viewportZoom).toBe("1.5000");
});

describe("Workspace task DOM integration", () => {
  const project = makeProject({ name: "任务工作区", node_count: 1 });
  const node = makeCanvasNode({
    node: { id: "node-1", project_id: project.id, name: "镜头 01", name_is_auto: false },
  });
  const waitID = (view: Awaited<ReturnType<typeof mountWorkspace>>, id: string, label: string) =>
    waitFor(() => Boolean(view.queryTestID(id)), label);
  const waitNode = () =>
    waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "node");
  const domTask = (id: string, nodeID: string, status: TaskSummary["status"], code = "") =>
    makeTaskSummary({
      id,
      project_id: project.id,
      node_id: nodeID,
      status,
      error_code: code,
      finished_at: code ? 2 : 0,
    });

  test("failed-task config entry opens the node without submitting until generate is clicked", async () => {
    const failure = domTask("failed-task", "node-1", "failed", "auth_failed");
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: [failure],
      configs: { "node-1": makeConfig({ revision: 3, prompt: "上次失败的提示词" }) },
      handle: async (method) =>
        method === "Nodes.SubmitNodeTask"
          ? structuredClone({ ...failure, status: "queued" })
          : undefined,
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });

    await waitNode();
    await click(view.byTestID("task-list-trigger"));
    await waitID(view, "task-list-popover", "popover");
    expect(view.queryTestID("task-failure-resubmit-failed-task")).toBeNull();
    await click(view.byTestID("task-failure-edit-config-failed-task"));
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.getAttribute("data-node-id") === "node-1",
      "dock",
    );
    const methods = () => backend.calls.map((entry) => entry.method);
    expect(methods()).toContain("Nodes.GetNodeConfig");
    expect(methods()).not.toContain("Nodes.SubmitNodeTask");

    await click(view.byTestID<HTMLButtonElement>("configuration-generate"));
    await flushMicrotasks(2);
    expect(methods()).toContain("Nodes.SubmitNodeTask");
  });

  test("task locate keeps the list and focus while projection is unready, then closes on a hit", async () => {
    const canvas = Promise.withResolvers<{ project: Project; nodes: CanvasNode[] }>();
    const readyCanvas = () => ({ project, nodes: [structuredClone(node)] });
    let initialRead = true;
    const backend = createWorkspaceBackend({
      project,
      tasks: [
        domTask("live", "node-1", "running"),
        domTask("missing", "node-missing", "failed", "auth_failed"),
      ],
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas")
          return initialRead ? ((initialRead = false), canvas.promise) : readyCanvas();
        if (method !== "Projects.UpdateViewport") return undefined;
        return { viewport: structuredClone(args[1] as Viewport) };
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });

    await click(view.byTestID("task-list-trigger"));
    await waitID(view, "task-item-live", "live row");
    const locate = (id: string) =>
      view
        .byTestID(`task-item-${id}`)
        .querySelector<HTMLButtonElement>('button[data-testid="task-item-main"]');
    const pending = locate("live")!;
    pending.focus();
    expect(document.activeElement).toBe(pending);
    await click(pending);
    await flushMicrotasks(2);
    expect(view.queryTestID("task-list-popover")).not.toBeNull();
    expect(document.activeElement).toBe(pending);
    const missingRow = () => view.byTestID("task-item-missing");
    expect(missingRow().querySelector('[data-testid="task-item-removed"]')).toBeNull();

    await act(async () => (canvas.resolve(readyCanvas()), await canvas.promise));
    await waitNode();
    await waitFor(
      () => Boolean(missingRow().querySelector('[data-testid="task-item-removed"]')),
      "removed row",
    );
    expect(missingRow().textContent).toContain("节点已移除");
    expect(locate("missing")).toBeNull();
    expect(view.queryTestID("task-failure-edit-config-missing")).toBeNull();

    await click(locate("live")!);
    await waitFor(() => !view.queryTestID("task-list-popover"), "task list close");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-1",
      "canvas focus",
    );
  });

  test("manual task refresh does not overwrite a task that has already reached terminal status in cache", async () => {
    let serverTasks: TaskSummary[] = [
      domTask("t-uncertain", "node-1", "uncertain", undefined),
    ];
    serverTasks[0] = {
      ...serverTasks[0]!,
      remote_task_id: "remote-1",
      allowed_actions: ["refresh", "abandon"],
    };
    const refreshGate = Promise.withResolvers<TaskSummary>();

    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      handle: async (method) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Generation.RefreshTask") return refreshGate.promise;
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    try {
      await waitNode();
      const hudDivider = view.byTestID("project-hud").querySelector('[role="separator"]');
      expect(hudDivider?.getAttribute("aria-hidden")).toBe("true");
      await click(view.byTestID("task-list-trigger"));
      await waitID(view, "task-action-refresh-t-uncertain", "refresh button");
      await click(view.byTestID("task-action-refresh-t-uncertain"));

      // 在手动刷新响应返回前，后端已完成任务并通过事件更新缓存为 succeeded
      const terminalTask = {
        ...serverTasks[0]!,
        status: "succeeded" as const,
        allowed_actions: [] as TaskSummary["allowed_actions"],
        finished_at: 10,
      };
      serverTasks = [terminalTask];
      await act(async () => {
        backend.emit("resourceChanged", {
          resource: "task",
          id: "t-uncertain",
          kind: "updated",
          revision: 5,
        });
      });
      await waitFor(
        () => view.queryTestID("task-action-refresh-t-uncertain") === null,
        "终态任务不再显示刷新按钮",
      );

      // 迟到的刷新响应仍返回非终态 uncertain，不能把缓存倒退覆写终态
      await act(async () => {
        refreshGate.resolve({
          ...terminalTask,
          status: "uncertain",
          finished_at: 0,
        });
        await flushMicrotasks(4);
      });
      expect(view.byTestID("task-item-t-uncertain").textContent).toContain("已完成");
      expect(view.queryTestID("task-action-refresh-t-uncertain")).toBeNull();
    } finally {
      refreshGate.resolve(serverTasks[0]!);
    }
  });
});

describe("Workspace bilingual HUD, save status, and task list", () => {
  test("renders HUD and empty task list in zh-Hans and en and updates live on locale switch", async () => {
    const project = makeProject({ name: "画布" });
    const backend = createWorkspaceBackend({ project });
    const view = await mountWorkspace({ mygo: backend.mygo, project });

    const settingsButton = view.byTestID("workspace-settings-button");
    const back = view.byTestID("back-to-projects");
    const nameInput = view.byTestID<HTMLInputElement>("project-name");
    const saveStatus = view.byTestID("save-status");
    const trigger = view.byTestID("task-list-trigger");
    const idleChip = view.byTestID("task-summary-idle");

    expect(settingsButton.textContent).toBe("");
    expect(settingsButton.getAttribute("aria-label")).toBe("设置");
    expect(settingsButton.getAttribute("title")).toBe("设置");
    expect(back.getAttribute("aria-label")).toBe("返回项目列表");
    expect(nameInput.getAttribute("aria-label")).toBe("项目名称");
    expect(saveStatus.textContent).toBe("已保存");
    expect(trigger.getAttribute("aria-label")).toBe("任务列表，任务已就绪");
    expect(idleChip.getAttribute("aria-label")).toBe("任务已就绪");
    await click(trigger);
    await waitFor(() => Boolean(view.queryTestID("task-list-popover")), "task popover open");
    expect(view.byTestID("task-list-empty").textContent).toContain("暂无任务记录");

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(settingsButton.getAttribute("aria-label")).toBe("Settings");
    expect(settingsButton.getAttribute("title")).toBe("Settings");
    expect(back.getAttribute("aria-label")).toBe("Back to projects");
    expect(nameInput.getAttribute("aria-label")).toBe("Project name");
    expect(saveStatus.textContent).toBe("Saved");
    expect(trigger.getAttribute("aria-label")).toBe("Tasks, Tasks ready");
    expect(idleChip.getAttribute("aria-label")).toBe("Tasks ready");
    expect(view.byTestID("task-list-popover").textContent).toContain("No tasks yet");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(settingsButton.getAttribute("aria-label")).toBe("设置");
    expect(view.byTestID("task-list-popover").textContent).toContain("暂无任务记录");
  });

  test("shows localized save failure state and retry control with structured error fallback", async () => {
    setLocaleForTest("en");
    let latestProject = makeProject({ name: "Canvas" });
    const backend = createWorkspaceBackend({
      project: latestProject,
      handle: async (method, args) => {
        if (method === "Projects.RenameProject") {
          throw new Error('kurobako_err:{"code":"internal_error"}');
        }
        if (method === "Projects.GetProject") return structuredClone(latestProject);
        latestProject = { ...latestProject, name: String(args[1] ?? latestProject.name) };
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project: latestProject });
    const nameInput = view.byTestID<HTMLInputElement>("project-name");
    await setInput(nameInput, "New Name");
    await act(async () => nameInput.blur());
    await waitFor(
      () => view.byTestID("save-status").getAttribute("data-state") === "error",
      "save failure",
    );
    const saveStatus = view.byTestID("save-status");
    expect(saveStatus.textContent).toContain("Save failed");
    expect(saveStatus.querySelector("span")?.getAttribute("title")).toBe(
      "Failed to save. Please try again",
    );
    expect(view.byTestID("retry-save").textContent).toBe("Retry");
    await expect(window.kurobakoFlushPending!()).rejects.toThrow(
      "Project still has unsaved changes",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(saveStatus.textContent).toContain("保存失败");
    expect(saveStatus.querySelector("span")?.getAttribute("title")).toBe("保存失败，请重试");
    expect(view.byTestID("retry-save").textContent).toBe("重试");
    await expect(window.kurobakoFlushPending!()).rejects.toThrow("项目仍有未保存的变更");
  });

  test("hides raw unknown save errors and updates the retry title on locale switch", async () => {
    setLocaleForTest("en");
    const project = makeProject({ name: "Canvas" });
    const backend = createWorkspaceBackend({
      project,
      handle: async (method) => {
        if (method === "Projects.RenameProject") throw new Error("disk exploded raw detail");
        if (method === "Projects.GetProject") return structuredClone(project);
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    const nameInput = view.byTestID<HTMLInputElement>("project-name");
    await setInput(nameInput, "New Name");
    await act(async () => nameInput.blur());
    await waitFor(
      () => view.byTestID("save-status").getAttribute("data-state") === "error",
      "save failure",
    );
    const saveStatus = view.byTestID("save-status");
    const title = () => saveStatus.querySelector("span")?.getAttribute("title") ?? null;
    expect(title()).toBe("Failed to save. Please try again");
    expect(saveStatus.textContent).not.toContain("disk exploded raw detail");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(title()).toBe("保存失败，请重试");
    expect(saveStatus.textContent).not.toContain("disk exploded raw detail");
  });
});
