import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { ReactFlowProvider } from "@xyflow/react";
import {
  createTextStreamEventHub,
  type TextStreamEventHub,
  type TextStreamSource,
} from "@/api/events";
import { createTextTaskStreamTracker, textStreamDisplayText, type TextStreamState } from "@/api/textStream";
import { TextLengthHint } from "@/components/shared/TextLengthHint";
import { TextDocumentContext } from "@/features/canvas/contexts";
import { TextNode } from "@/features/canvas/nodes/TextNode";
import { ConfigurationTaskFeedback } from "@/features/configuration/configurationPanelView";
import { TaskListPopover } from "@/features/workspace/TaskListPopover";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView, deriveTaskUnit } from "@/lib/taskState";
import type { TextStreamEvent, TextStreamSnapshot } from "@/mygo";
import { cleanupDom, click, render, waitFor } from "./helpers/dom";
import { makeNode, makeTaskSummary } from "./helpers/factories";

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});

interface DeferredSnapshot {
  resolve: (snapshot: TextStreamSnapshot) => void;
}

function makeTrackerFixture() {
  const order: string[] = [];
  const listeners = new Set<(event: TextStreamEvent) => void>();
  const gates: DeferredSnapshot[] = [];
  const attachCalls: string[] = [];
  const subscribe = (listener: (event: TextStreamEvent) => void) => {
    order.push("subscribe");
    listeners.add(listener);
    return () => {
      order.push("unsubscribe");
      listeners.delete(listener);
    };
  };
  const attach = (taskID: string) => {
    order.push("attach");
    attachCalls.push(taskID);
    return new Promise<TextStreamSnapshot>((resolve) => {
      gates.push({ resolve });
    });
  };
  const emit = (event: TextStreamEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { order, gates, attachCalls, subscribe, attach, emit };
}

function snapshot(overrides: Partial<TextStreamSnapshot> = {}): TextStreamSnapshot {
  return {
    attached: true,
    task_id: "task-1",
    node_id: "node-1",
    phase: "streaming",
    snapshot_seq: 0,
    text: "",
    reasoning: "",
    started_at: 1,
    ...overrides,
  };
}

function event(
  seq: number,
  overrides: Partial<TextStreamEvent> = {},
): TextStreamEvent {
  return {
    task_id: "task-1",
    project_id: "project-1",
    node_id: "node-1",
    seq,
    phase: "streaming",
    ...overrides,
  };
}

async function flushPromises(turns = 3): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

describe("textStream tracker protocol", () => {
  test("controlled hub switches source when the runtime changes", () => {
    let runtimeKey = "runtime-a";
    const sourceListeners = new Set<(payload: TextStreamEvent) => void>();
    let sourceSubscriptions = 0;
    const source: TextStreamSource = (listener) => {
      sourceSubscriptions += 1;
      sourceListeners.add(listener);
      return () => {
        sourceListeners.delete(listener);
      };
    };
    const hub: TextStreamEventHub = createTextStreamEventHub(
      (listener) => {
        const subscribedKey = runtimeKey;
        return source((payload) => {
          if (subscribedKey === "runtime-a") listener(payload);
          else listener({ ...payload, text_delta: "new-runtime" });
        });
      },
      () => runtimeKey,
    );
    const received: string[] = [];
    const unsubscribe = hub.subscribe((payload) => received.push(payload.text_delta ?? ""));
    runtimeKey = "runtime-b";
    unsubscribe();
    const unsubscribeNext = hub.subscribe((payload) => received.push(payload.text_delta ?? ""));
    for (const listener of sourceListeners) listener(event(1, { text_delta: "original" }));
    unsubscribeNext();
    expect(sourceSubscriptions).toBe(2);
    expect(received).toEqual(["new-runtime"]);
  });

  test("subscribes before attach, buffers early events, replays ascending, and ignores stale seq", async () => {
    const fixture = makeTrackerFixture();
    const states: TextStreamState[] = [];
    const tracker = createTextTaskStreamTracker({
      taskID: "task-1",
      subscribe: fixture.subscribe,
      attach: fixture.attach,
      onStateChange: (state) => states.push(state),
    });
    tracker.start();
    expect(fixture.order).toEqual(["subscribe", "attach"]);

    fixture.emit(event(3, { text_delta: "C" }));
    fixture.emit(event(1, { reasoning_delta: "R" }));
    fixture.emit(event(2, { text_delta: "B" }));
    fixture.gates[0]!.resolve(snapshot({ snapshot_seq: 0 }));
    await flushPromises();

    expect(tracker.getState()).toMatchObject({
      status: "attached",
      attached: true,
      phase: "streaming",
      seq: 3,
      text: "BC",
      reasoning: "R",
    });

    fixture.emit(event(2, { text_delta: "repeat" }));
    fixture.emit(event(4, { text_delta: "D", reasoning_delta: "S" }));
    fixture.emit({ ...event(5, { text_delta: "other" }), task_id: "task-other" });
    expect(tracker.getState()).toMatchObject({ seq: 4, text: "BCD", reasoning: "RS" });

    tracker.dispose();
    expect(fixture.order.at(-1)).toBe("unsubscribe");
  });

  test("gap reattaches idempotently, keeps buffered events, and handles late snapshots without duplication", async () => {
    const fixture = makeTrackerFixture();
    const tracker = createTextTaskStreamTracker({
      taskID: "task-1",
      subscribe: fixture.subscribe,
      attach: fixture.attach,
    });
    tracker.start();
    fixture.gates[0]!.resolve(snapshot({ snapshot_seq: 2, text: "AB", reasoning: "R" }));
    await flushPromises();
    expect(tracker.getState()).toMatchObject({ seq: 2, text: "AB", reasoning: "R" });

    fixture.emit(event(3, { text_delta: "C" }));
    fixture.emit(event(5, { text_delta: "E" }));
    expect(fixture.attachCalls).toHaveLength(2);
    expect(tracker.getState()).toMatchObject({ status: "buffering", attached: false, text: "ABC" });

    fixture.emit(event(6, { text_delta: "F" }));
    fixture.gates[1]!.resolve(
      snapshot({ snapshot_seq: 5, text: "ABCDE", reasoning: "RR" }),
    );
    await flushPromises();
    expect(tracker.getState()).toMatchObject({
      status: "attached",
      seq: 6,
      text: "ABCDEF",
      reasoning: "RR",
    });

    // 新的跳号触发重试，期间若快照落后于已缓冲序号，则继续幂等重调直至快照覆盖
    fixture.emit(event(8, { text_delta: "H" }));
    expect(fixture.attachCalls).toHaveLength(3);
    fixture.emit(event(9, { text_delta: "I" }));
    fixture.gates[2]!.resolve(snapshot({ snapshot_seq: 4, text: "ABCD" }));
    await flushPromises();
    expect(fixture.attachCalls).toHaveLength(4);
    expect(tracker.getState()).toMatchObject({ status: "buffering", text: "ABCD", seq: 4 });

    fixture.gates[3]!.resolve(snapshot({ snapshot_seq: 8, text: "ABCDEFGH", reasoning: "RR" }));
    await flushPromises();
    expect(tracker.getState()).toMatchObject({
      status: "attached",
      seq: 9,
      text: "ABCDEFGHI",
      reasoning: "RR",
    });
    tracker.dispose();
  });

  test("attached false drops buffered events and requests database fallback once", async () => {
    const fixture = makeTrackerFixture();
    let fallbacks = 0;
    const tracker = createTextTaskStreamTracker({
      taskID: "task-1",
      subscribe: fixture.subscribe,
      attach: fixture.attach,
      onFallbackToDatabase: () => {
        fallbacks += 1;
      },
    });
    tracker.start();
    fixture.emit(event(1, { text_delta: "buffered" }));
    fixture.gates[0]!.resolve(
      snapshot({ attached: false, phase: "closed", snapshot_seq: 0, text: "ignored" }),
    );
    await flushPromises();
    expect(fallbacks).toBe(1);
    expect(tracker.getState()).toMatchObject({
      status: "closed",
      attached: false,
      phase: "closed",
      text: "",
      reasoning: "",
    });
    fixture.emit(event(2, { text_delta: "late" }));
    expect(tracker.getState().text).toBe("");
    tracker.dispose();
  });

  test("closed event clears reasoning immediately and notifies database fallback", async () => {
    const fixture = makeTrackerFixture();
    let fallbacks = 0;
    const tracker = createTextTaskStreamTracker({
      taskID: "task-1",
      subscribe: fixture.subscribe,
      attach: fixture.attach,
      onFallbackToDatabase: () => {
        fallbacks += 1;
      },
    });
    tracker.start();
    fixture.gates[0]!.resolve(snapshot({ snapshot_seq: 1, text: "正文", reasoning: "思考" }));
    await flushPromises();
    fixture.emit(event(2, { reasoning_delta: "增量" }));
    expect(tracker.getState().reasoning).toBe("思考增量");
    fixture.emit(event(3, { phase: "closed" }));
    expect(fallbacks).toBe(1);
    expect(tracker.getState()).toMatchObject({
      status: "closed",
      attached: false,
      phase: "closed",
      reasoning: "",
      text: "",
      seq: 3,
    });
    tracker.dispose();
  });

  test("awaiting decision reattaches for authoritative frozen text and drops reasoning", async () => {
    const fixture = makeTrackerFixture();
    const tracker = createTextTaskStreamTracker({
      taskID: "task-1",
      subscribe: fixture.subscribe,
      attach: fixture.attach,
    });
    tracker.start();
    fixture.gates[0]!.resolve(
      snapshot({ snapshot_seq: 1, text: "已发布", reasoning: "思考中" }),
    );
    await flushPromises();
    expect(tracker.getState()).toMatchObject({
      status: "attached",
      phase: "streaming",
      text: "已发布",
      reasoning: "思考中",
    });

    fixture.emit(event(2, { phase: "awaiting_decision" }));
    expect(fixture.attachCalls).toHaveLength(2);
    expect(tracker.getState()).toMatchObject({ status: "buffering", attached: false, reasoning: "" });
    fixture.gates[1]!.resolve(
      snapshot({
        phase: "awaiting_decision",
        snapshot_seq: 2,
        text: "已发布",
        reasoning: "",
        frozen_text: "已发布待确认尾部",
      }),
    );
    await flushPromises();
    expect(tracker.getState()).toMatchObject({
      status: "attached",
      attached: true,
      phase: "awaiting_decision",
      seq: 2,
      reasoning: "",
      frozenText: "已发布待确认尾部",
    });
    expect(textStreamDisplayText(tracker.getState())).toBe("已发布待确认尾部");
    tracker.dispose();
  });
});

describe("TextNode textStream UI", () => {
  function installStreamMygo(options: {
    attach: (taskID: string) => Promise<TextStreamSnapshot>;
    getNode: () => unknown;
  }) {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const mygo = {
      call: async (method: string, ...args: unknown[]) => {
        calls.push({ method, args });
        if (method === "Generation.AttachTextTaskStream") {
          return options.attach(String(args[0]));
        }
        if (method === "Nodes.GetNode") return options.getNode();
        throw new Error(`unexpected call ${method}`);
      },
      on: (name: string, listener: (payload: unknown) => void) => {
        const bucket = listeners.get(name) ?? new Set<(payload: unknown) => void>();
        bucket.add(listener);
        listeners.set(name, bucket);
        return () => {
          bucket.delete(listener);
        };
      },
    };
    const globals = globalThis as Record<string, unknown>;
    const previous = globals.mygo;
    globals.mygo = mygo;
    return {
      calls,
      emit: (name: string, payload: unknown) => {
        for (const listener of listeners.get(name) ?? []) listener(payload);
      },
      restore: () => {
        if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
        else globals.mygo = previous;
      },
    };
  }

  test("renders live text and collapsed reasoning, then clears thought and reloads DB body on close", async () => {
    setLocaleForTest("zh-Hans");
    let dbText = "旧正文";
    let getNodeCalls = 0;
    const runtime = installStreamMygo({
      attach: async () =>
        snapshot({
          snapshot_seq: 1,
          text: "流式正文",
          reasoning: "第一段思考",
        }),
      getNode: () => {
        getNodeCalls += 1;
        return makeNode({ id: "text-1", type: "text", text_body: dbText });
      },
    });
    try {
      const view = await render(
        <ReactFlowProvider>
          <TextNode
            id="text-1"
            data={{
              name: "文本 1",
              displayTask: deriveTaskUnit([makeTaskSummary({
                id: "task-1",
                node_id: "text-1",
                node_kind: "text",
                status: "running",
              })]),
            }}
          />
        </ReactFlowProvider>,
      );
      await waitFor(
        () => view.container.querySelector(".markdown-preview")?.textContent?.includes("流式正文") ?? false,
        "streaming body",
      );
      const trigger = view.byTestID<HTMLButtonElement>("text-reasoning-trigger");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(view.queryTestID("text-reasoning-content")).toBeNull();
      expect(view.container.querySelector(".markdown-preview")?.textContent).not.toContain(
        "第一段思考",
      );

      await act(async () => {
        runtime.emit("textStream", event(2, { text_delta: "续写", reasoning_delta: "追加" }));
      });
      await waitFor(
        () =>
          view.container.querySelector(".markdown-preview")?.textContent?.includes("流式正文续写") ??
          false,
        "live body append",
      );

      await click(trigger);
      await waitFor(
        () => view.byTestID("text-reasoning-content").textContent?.includes("第一段思考追加") ?? false,
        "expanded reasoning",
      );
      expect(view.byTestID("text-reasoning-content").classList.contains("nowheel")).toBe(true);
      expect(view.container.querySelector(".markdown-preview")?.textContent).not.toContain("追加");

      dbText = "数据库终稿";
      const callsBeforeClose = getNodeCalls;
      await act(async () => {
        runtime.emit("textStream", event(3, { phase: "closed" }));
      });
      await waitFor(
        () =>
          (view.queryTestID("text-reasoning-trigger") === null &&
            view.container.querySelector(".markdown-preview")?.textContent?.includes("数据库终稿")) ??
          false,
        "closed reloads DB body",
      );
      expect(getNodeCalls).toBeGreaterThan(callsBeforeClose);
    } finally {
      runtime.restore();
    }
  });

  test("shows length truncation hint in both locales", async () => {
    setLocaleForTest("zh-Hans");
    const view = await render(
      <TextLengthHint finishReason="length" />,
    );
    expect(view.byTestID("text-length-hint").textContent).toContain("输出达到长度上限，内容已截断");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("text-length-hint").textContent).toContain(
      "Output reached the length limit and was truncated",
    );
  });

  test("shows length truncation hint on a text node card whose latest task hit the limit", async () => {
    setLocaleForTest("zh-Hans");
    const view = await render(
      <ReactFlowProvider>
        <TextDocumentContext
          value={{ body: () => "已截断正文", change: () => {}, flush: () => {}, revision: () => 0 }}
        >
          <TextNode
            id="text-1"
            data={{
              name: "文本 1",
              latestTask: deriveTaskUnit([makeTaskSummary({
                id: "task-length",
                node_id: "text-1",
                node_kind: "text",
                status: "succeeded",
                finish_reason: "length",
              })]),
            }}
          />
        </TextDocumentContext>
      </ReactFlowProvider>,
    );
    expect(view.byTestID("text-length-hint").textContent).toContain("输出达到长度上限，内容已截断");
  });

  test("shows length truncation hint in task list and configuration task feedback", async () => {
    setLocaleForTest("zh-Hans");
    const succeeded = makeTaskSummary({
      id: "task-length",
      node_id: "text-1",
      node_kind: "text",
      status: "succeeded",
      finish_reason: "length",
    });
    const listView = await render(
      <TaskListPopover
        open
        onOpenChange={() => {}}
        view={deriveProjectTaskView({ list_tasks: [succeeded], node_latest_tasks: [succeeded] })}
        taskControl={{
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
        }}
        taskListError=""
        onDismiss={() => {}}
        onClearFinished={() => {}}
        onFocusNode={() => {}}
        nodeProjection={new Map()}
        canvasReadState="loading"
        onEditConfig={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(listView.byTestID("text-length-hint").textContent).toContain(
      "输出达到长度上限，内容已截断",
    );
    await listView.unmount();

    const feedbackView = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={deriveTaskUnit([succeeded])}
        failureTask={null}
        taskActions={[]}
        pendingTaskAction={undefined}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(feedbackView.byTestID("text-length-hint").textContent).toContain(
      "输出达到长度上限，内容已截断",
    );
    await feedbackView.unmount();

    const superseded = makeTaskSummary({
      id: "task-length-old",
      node_id: "text-1",
      node_kind: "text",
      status: "succeeded",
      finish_reason: "length",
      output_asset_id: "asset-generated",
    });
    const undoneFeedbackView = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={deriveTaskUnit([superseded])}
        currentAssetID="asset-restored"
        failureTask={null}
        taskActions={[]}
        pendingTaskAction={undefined}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(undoneFeedbackView.queryTestID("text-length-hint")).toBeNull();
    await undoneFeedbackView.unmount();

    const undoneCardView = await render(
      <ReactFlowProvider>
        <TextDocumentContext
          value={{ body: () => "原正文", change: () => {}, flush: () => {}, revision: () => 0 }}
        >
          <TextNode
            id="text-1"
            data={{
              name: "文本 1",
              currentAssetID: "asset-restored",
              latestTask: deriveTaskUnit([superseded]),
            }}
          />
        </TextDocumentContext>
      </ReactFlowProvider>,
    );
    expect(undoneCardView.queryTestID("text-length-hint")).toBeNull();
  });
});
