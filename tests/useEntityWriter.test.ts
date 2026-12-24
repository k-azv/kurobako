import { act, createElement } from "react";
import { describe, expect, test } from "bun:test";
import {
  discardFailedEntityWrite,
  enqueueEntityWrite,
  enqueueEntityWrites,
  flushAllEntityWriters,
  flushEntityWriter,
  retryFailedEntityWrites,
  useEntityWriter,
  useFailedEntityWrites,
  type EntityWriterResult,
  type FailedEntityWrite,
} from "@/api/useEntityWriter";
import { promptTokensEqual } from "@/lib/promptTokens";
import type { PromptToken } from "@/mygo";
import { flushMicrotasks, render, waitFor } from "./helpers/dom";

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve: (value: Value) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<Value = void>(): Deferred<Value> {
  let resolve!: (value: Value) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessProps {
  entityID: string;
  serverValue: string;
  write: (entityID: string, value: string) => Promise<string | void>;
  debounceMs?: number;
  registerExitFlush?: (flush: () => Promise<void>) => (() => void) | void;
  onState: (state: EntityWriterResult<string>) => void;
}

function WriterHarness(props: HarnessProps): React.JSX.Element {
  const writer = useEntityWriter({
    entityID: props.entityID,
    serverValue: props.serverValue,
    write: props.write,
    debounceMs: props.debounceMs,
    registerExitFlush: props.registerExitFlush,
  });
  props.onState(writer);
  return createElement("input", {
    "data-testid": "entity-input",
    value: writer.value,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => writer.onChange(event.target.value),
    onBlur: writer.onBlur,
  });
}

interface TokenHarnessProps {
  entityID: string;
  serverValue: PromptToken[];
  write: (entityID: string, value: PromptToken[]) => Promise<PromptToken[] | void>;
  onState: (state: EntityWriterResult<PromptToken[]>) => void;
}

function TokenWriterHarness(props: TokenHarnessProps): React.JSX.Element {
  const writer = useEntityWriter({
    entityID: props.entityID,
    serverValue: props.serverValue,
    write: props.write,
    isEqual: promptTokensEqual,
  });
  props.onState(writer);
  return createElement("input", {
    "data-testid": "token-input",
    value: writer.value.map((token) => token.text ?? token.fallback_label ?? "").join(""),
    onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
      writer.onChange([{ type: "text", text: event.target.value }]),
    onBlur: writer.onBlur,
  });
}

describe("useEntityWriter", () => {
  test("dirty 期间拒绝后端刷新覆盖，保存干净后恢复同步", async () => {
    let latest!: EntityWriterResult<string>;
    const gate = createDeferred<string>();
    const writes: Array<[string, string]> = [];
    const write = (id: string, value: string) => {
      writes.push([id, value]);
      return gate.promise;
    };

    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-1",
        serverValue: "初始标题",
        write,
        debounceMs: 25,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    // clean 状态下跟随服务端刷新
    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-1",
        serverValue: "服务端同步标题",
        write,
        debounceMs: 25,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("服务端同步标题");
    expect(latest.isDirty).toBe(false);

    // 本地修改进入 dirty，期间服务端推送不得覆盖输入框
    await act(async () => {
      latest.onChange("用户正在编辑");
    });
    expect(latest.value).toBe("用户正在编辑");
    expect(latest.isDirty).toBe(true);

    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-1",
        serverValue: "并发后端刷新",
        write,
        debounceMs: 25,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("用户正在编辑");
    expect(latest.isDirty).toBe(true);

    // 触发落盘并完成后，再次收到服务端刷新应正常同步
    await act(async () => {
      void latest.flush();
    });
    expect(writes).toEqual([["node-1", "用户正在编辑"]]);
    await act(async () => {
      gate.resolve("用户正在编辑");
      await flushMicrotasks(2);
    });
    expect(latest.isDirty).toBe(false);
    expect(latest.isSaving).toBe(false);

    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-1",
        serverValue: "保存后的服务端更新",
        write,
        debounceMs: 25,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("保存后的服务端更新");
  });

  test("同一实体严格串行写入并丢弃迟到响应，切换实体隔离旧响应", async () => {
    let latest!: EntityWriterResult<string>;
    const started: Array<[string, string]> = [];
    const gates: Array<Deferred<string>> = [];
    let inFlight = 0;
    let maxConcurrency = 0;

    const write = (id: string, value: string): Promise<string> => {
      inFlight += 1;
      maxConcurrency = Math.max(maxConcurrency, inFlight);
      started.push([id, value]);
      const gate = createDeferred<string>();
      gates.push(gate);
      return gate.promise.finally(() => {
        inFlight -= 1;
      });
    };

    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-serial",
        serverValue: "v0",
        write,
        debounceMs: 20,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    // 发出第一笔写入后保持在途，再立即录入第二笔并 flush
    await act(async () => {
      latest.onChange("v1");
    });
    await act(async () => {
      void latest.flush();
    });
    expect(started).toEqual([["node-serial", "v1"]]);

    await act(async () => {
      latest.onChange("v2");
    });
    await act(async () => {
      void latest.flush();
    });
    // 第一笔未结束前，第二笔不得并行启动
    expect(started).toEqual([["node-serial", "v1"]]);
    expect(maxConcurrency).toBe(1);

    // 第一笔迟到响应（带服务端规范化值）不得覆盖当前 v2，也不得清除 dirty
    await act(async () => {
      gates[0]!.resolve("v1-normalized");
      await flushMicrotasks(2);
    });
    expect(latest.value).toBe("v2");
    expect(latest.isDirty).toBe(true);
    expect(started).toEqual([
      ["node-serial", "v1"],
      ["node-serial", "v2"],
    ]);
    expect(maxConcurrency).toBe(1);

    // 在 v2 尚未结束时切换到 node-other，v2 迟到响应与错误都必须被隔离
    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-other",
        serverValue: "other-initial",
        write,
        debounceMs: 20,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("other-initial");
    expect(latest.isDirty).toBe(false);

    await act(async () => {
      gates[1]!.reject(new Error('kurobako_err:{"code":"node_not_found"}'));
      await flushMicrotasks(2);
    });
    expect(latest.value).toBe("other-initial");
    expect(latest.error).toBeNull();
    expect(latest.isDirty).toBe(false);
  });

  test("失焦、卸载与退出回调都会 flush 最后一次防抖输入", async () => {
    let latest!: EntityWriterResult<string>;
    const writes: Array<[string, string]> = [];
    const write = async (id: string, value: string): Promise<void> => {
      writes.push([id, value]);
    };

    const registeredCallbacks: Array<() => Promise<void>> = [];
    const registerExitFlush = (flush: () => Promise<void>) => {
      registeredCallbacks.push(flush);
      return () => {
        const idx = registeredCallbacks.indexOf(flush);
        if (idx >= 0) registeredCallbacks.splice(idx, 1);
      };
    };

    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-flush",
        serverValue: "start",
        write,
        debounceMs: 5000,
        registerExitFlush,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    // 1) 失焦立即 flush 防抖输入
    await act(async () => {
      latest.onChange("after-blur");
    });
    expect(writes).toEqual([]);
    await act(async () => {
      latest.onBlur();
      await flushMicrotasks(2);
    });
    expect(writes).toEqual([["node-flush", "after-blur"]]);

    // 2) 注册退出回调与全局 flushAllEntityWriters 均可立即 flush
    await act(async () => {
      latest.onChange("before-exit-callback");
    });
    expect(registeredCallbacks.length).toBe(1);
    await act(async () => {
      await registeredCallbacks[0]!();
    });
    expect(writes).toEqual([
      ["node-flush", "after-blur"],
      ["node-flush", "before-exit-callback"],
    ]);

    await act(async () => {
      latest.onChange("before-global-exit");
    });
    await act(async () => {
      await flushAllEntityWriters();
    });
    expect(writes).toEqual([
      ["node-flush", "after-blur"],
      ["node-flush", "before-exit-callback"],
      ["node-flush", "before-global-exit"],
    ]);

    // 3) 卸载时立即 flush 尚未发出的最后一次防抖输入并清理退出回调
    await act(async () => {
      latest.onChange("on-unmount");
    });
    await view.unmount();
    await waitFor(() => writes.length === 4, "unmount flush");
    expect(writes[3]).toEqual(["node-flush", "on-unmount"]);
    expect(registeredCallbacks.length).toBe(0);
  });

  test("不做业务数据乐观更新，失败时保留本地输入并支持重试恢复", async () => {
    let latest!: EntityWriterResult<string>;
    let serverRecord = "权威服务端值";
    let shouldFail = true;
    const attempts: string[] = [];

    const write = async (_id: string, value: string): Promise<string> => {
      attempts.push(value);
      if (shouldFail) {
        throw new Error('kurobako_err:{"code":"node_not_found"}');
      }
      serverRecord = value;
      return value;
    };

    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-retry",
        serverValue: serverRecord,
        write,
        debounceMs: 20,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    await act(async () => {
      latest.onChange("待保存的新值");
    });
    // 写入完成前服务端业务数据不得被乐观修改
    expect(serverRecord).toBe("权威服务端值");

    let flushError: unknown = null;
    await act(async () => {
      try {
        await latest.flush();
      } catch (cause) {
        flushError = cause;
      }
    });
    expect(flushError).toBeInstanceOf(Error);
    expect(serverRecord).toBe("权威服务端值");
    expect(latest.value).toBe("待保存的新值");
    expect(latest.isDirty).toBe(true);
    expect(latest.error).toBe("Node not found");

    // 失败状态下即使后端刷新也不得覆盖用户未保存输入
    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-retry",
        serverValue: "远端另一版本",
        write,
        debounceMs: 20,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("待保存的新值");
    expect(latest.error).toBe("Node not found");

    // 重试成功后业务数据更新、错误清零且退出 dirty
    shouldFail = false;
    await act(async () => {
      await latest.retry();
    });
    expect(attempts).toEqual(["待保存的新值", "待保存的新值"]);
    expect(serverRecord).toBe("待保存的新值");
    expect(latest.value).toBe("待保存的新值");
    expect(latest.error).toBeNull();
    expect(latest.isDirty).toBe(false);
  });

  test("flushAllEntityWriters 会等待已卸载实例与直接入队的 entityQueues 写任务并传播失败", async () => {
    const gate = createDeferred<void>();
    let finished = false;
    void enqueueEntityWrite("node-detached", async () => {
      await gate.promise;
      finished = true;
    });

    let flushSettled = false;
    const flushPromise = flushAllEntityWriters().then(() => {
      flushSettled = true;
    });
    await flushMicrotasks(3);
    expect(flushSettled).toBe(false);
    expect(finished).toBe(false);

    gate.resolve(undefined);
    await flushPromise;
    expect(flushSettled).toBe(true);
    expect(finished).toBe(true);

    const failGate = createDeferred<void>();
    void enqueueEntityWrite("node-failing", async () => {
      await failGate.promise;
      throw new Error("save failed in queue");
    }).catch(() => {});
    const failingFlush = flushAllEntityWriters();
    failGate.resolve(undefined);
    await expect(failingFlush).rejects.toThrow("save failed in queue");
  });

  test("切换实体时清理写入捕获旧实体值与写回调，不被新实体状态覆盖", async () => {
    let latest!: EntityWriterResult<string>;
    const writesA: Array<[string, string]> = [];
    const writesB: Array<[string, string]> = [];
    const writeA = async (id: string, value: string): Promise<void> => {
      writesA.push([id, value]);
    };
    const writeB = async (id: string, value: string): Promise<void> => {
      writesB.push([id, value]);
    };

    const view = await render(
      createElement(WriterHarness, {
        entityID: "entity-a",
        serverValue: "A-init",
        write: writeA,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    await act(async () => {
      latest.onChange("A-unsaved");
    });

    await view.rerender(
      createElement(WriterHarness, {
        entityID: "entity-b",
        serverValue: "B-init",
        write: writeB,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    await waitFor(() => writesA.length === 1, "entity-a cleanup flush");
    expect(writesA).toEqual([["entity-a", "A-unsaved"]]);
    expect(writesB).toEqual([]);
    expect(latest.value).toBe("B-init");
  });

  test("A -> B -> A 切回后旧会话同版本号响应不得覆盖新会话输入", async () => {
    let latest!: EntityWriterResult<string>;
    const gates: Array<Deferred<string>> = [];
    const started: Array<[string, string]> = [];
    const write = (id: string, value: string): Promise<string> => {
      started.push([id, value]);
      const gate = createDeferred<string>();
      gates.push(gate);
      return gate.promise;
    };

    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-a",
        serverValue: "initial",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    // 旧会话 A 发起版本 1 写入且尚未完成
    await act(async () => {
      latest.onChange("old-A-v1");
    });
    await act(async () => {
      void latest.flush();
    });
    expect(started).toEqual([["node-a", "old-A-v1"]]);

    // 切到 B 再切回 A，新会话 A 也编辑到版本 1（尚未提交）
    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-b",
        serverValue: "B-val",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-a",
        serverValue: "initial",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    await act(async () => {
      latest.onChange("new-A-v1");
    });

    // 旧会话 A 响应到达，不得覆写新会话输入或将其标记为已确认
    await act(async () => {
      gates[0]!.resolve("old-A-v1");
      await flushMicrotasks(3);
    });
    expect(latest.value).toBe("new-A-v1");
    expect(latest.isDirty).toBe(true);

    // 新会话失焦冲刷仍会提交 new-A-v1
    await act(async () => {
      void latest.flush();
      await flushMicrotasks(2);
    });
    expect(started).toEqual([
      ["node-a", "old-A-v1"],
      ["node-a", "new-A-v1"],
    ]);
    gates[1]!.resolve("new-A-v1");
  });

  test("已卸载面板的失败写入保留到全局恢复状态并阻止退出，支持重试或放弃", async () => {
    let latest!: EntityWriterResult<string>;
    let observedFailures: Readonly<Record<string, FailedEntityWrite>> = {};
    let shouldFail = true;
    const writes: Array<[string, string]> = [];
    const write = async (id: string, value: string): Promise<void> => {
      writes.push([id, value]);
      if (shouldFail) throw new Error("disk busy");
    };

    function FailureObserver(): React.JSX.Element | null {
      observedFailures = useFailedEntityWrites();
      return null;
    }

    const observerView = await render(createElement(FailureObserver));
    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-detached-fail",
        serverValue: "orig",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    await act(async () => {
      latest.onChange("unsaved-prompt");
    });
    await act(async () => {
      try {
        await latest.flush();
      } catch {
        // expected failure
      }
    });
    expect(observedFailures["node-detached-fail"]?.value).toBe("unsaved-prompt");

    // 关闭配置面板卸载写入器后，失败状态继续保留并阻断全局退出冲刷
    await view.unmount();
    await expect(flushAllEntityWriters()).rejects.toThrow("disk busy");
    expect(observedFailures["node-detached-fail"]?.value).toBe("unsaved-prompt");

    // 重新打开同一实体时优先恢复未保存输入与错误态
    const reopened = await render(
      createElement(WriterHarness, {
        entityID: "node-detached-fail",
        serverValue: "orig",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("unsaved-prompt");
    expect(latest.isDirty).toBe(true);
    expect(latest.error).toBeTruthy();
    await reopened.unmount();

    // 后端恢复后经全局重试落盘并清除失败态
    shouldFail = false;
    await act(async () => {
      await retryFailedEntityWrites(["node-detached-fail"]);
    });
    expect(observedFailures["node-detached-fail"]).toBeUndefined();
    await flushAllEntityWriters();

    // 明确放弃也应清除失败态并放行退出
    shouldFail = true;
    const view2 = await render(
      createElement(WriterHarness, {
        entityID: "node-discard",
        serverValue: "init",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    await act(async () => {
      latest.onChange("drop-me");
    });
    await view2.unmount();
    await waitFor(() => Boolean(observedFailures["node-discard"]), "detached failure recorded");
    await act(async () => {
      discardFailedEntityWrite("node-discard");
    });
    expect(observedFailures["node-discard"]).toBeUndefined();
    await flushAllEntityWriters();
    await observerView.unmount();
  });

  test("Promise<void> 写入期间到达的服务端规范化 serverValue 在确认后正确同步", async () => {
    let latest!: EntityWriterResult<string>;
    const gate = createDeferred<void>();
    const write = async (): Promise<void> => gate.promise;

    const view = await render(
      createElement(WriterHarness, {
        entityID: "node-void",
        serverValue: "initial",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );

    await act(async () => {
      latest.onChange("  trimmed  ");
    });
    await act(async () => {
      void latest.flush();
    });

    // 写入在途期间服务端通过查询推送了规范化后的值
    await view.rerender(
      createElement(WriterHarness, {
        entityID: "node-void",
        serverValue: "trimmed",
        write,
        debounceMs: 5000,
        onState: (state) => {
          latest = state;
        },
      }),
    );
    expect(latest.value).toBe("  trimmed  ");

    await act(async () => {
      gate.resolve(undefined);
      await flushMicrotasks(3);
    });
    expect(latest.isDirty).toBe(false);
    expect(latest.value).toBe("trimmed");
  });

  test("flushEntityWriter 仅冲刷目标实体且不等待或传播其他实体的写入失败", async () => {
    let targetState!: EntityWriterResult<string>;
    let otherState!: EntityWriterResult<string>;
    const targetWrites: Array<[string, string]> = [];

    const viewTarget = await render(
      createElement(WriterHarness, {
        entityID: "entity-target",
        serverValue: "t-0",
        write: async (id, value) => {
          targetWrites.push([id, value]);
        },
        debounceMs: 5000,
        onState: (state) => {
          targetState = state;
        },
      }),
    );

    const otherSlowGate = createDeferred<void>();
    const viewOther = await render(
      createElement(WriterHarness, {
        entityID: "entity-other-failing",
        serverValue: "o-0",
        write: async () => {
          await otherSlowGate.promise;
          throw new Error("other entity write failed");
        },
        debounceMs: 5000,
        onState: (state) => {
          otherState = state;
        },
      }),
    );

    // 其他实体先触发一笔挂起且注定失败的写入，同时再给另一个未挂载实体挂入阻塞队列任务
    const detachedBlockedGate = createDeferred<void>();
    void enqueueEntityWrite("entity-other-blocked", async () => {
      await detachedBlockedGate.promise;
      throw new Error("blocked entity error");
    }).catch(() => {});

    await act(async () => {
      otherState.onChange("o-fail");
    });
    await act(async () => {
      void otherState.flush().catch(() => {});
    });

    await act(async () => {
      targetState.onChange("t-1");
    });

    // 目标实体的冲刷必须立即完成并忽略其他实体的挂起与失败
    await act(async () => {
      await flushEntityWriter("entity-target");
    });
    expect(targetWrites).toEqual([["entity-target", "t-1"]]);

    // 卸载目标实体且写入失败后，单实体冲刷仍会重试该实体并传播其自身错误
    let failTarget = true;
    const targetRetryView = await render(
      createElement(WriterHarness, {
        entityID: "entity-target-retry",
        serverValue: "init",
        write: async (id, value) => {
          targetWrites.push([id, value]);
          if (failTarget) throw new Error("target retry failed");
        },
        debounceMs: 5000,
        onState: (state) => {
          targetState = state;
        },
      }),
    );
    await act(async () => {
      targetState.onChange("t-unsaved");
    });
    await act(async () => {
      await targetState.flush().catch(() => {});
    });
    await targetRetryView.unmount();

    await expect(flushEntityWriter("entity-target-retry")).rejects.toThrow("target retry failed");
    failTarget = false;
    await flushEntityWriter("entity-target-retry");

    otherSlowGate.resolve(undefined);
    detachedBlockedGate.resolve(undefined);
    await flushMicrotasks(2);
    discardFailedEntityWrite("entity-other-failing");
    await viewOther.unmount();
    await viewTarget.unmount();
  });

  test("isEqual treats structurally equal prompt tokens as the same server value", async () => {
    let latest!: EntityWriterResult<PromptToken[]>;
    const writes: PromptToken[][] = [];
    const serverToken = (value: string): TokenHarnessProps => ({
      entityID: "node-token",
      serverValue: [{ type: "text", text: value }],
      write: async (_id, value) => {
        writes.push(value);
        return value;
      },
      onState: (state) => {
        latest = state;
      },
    });

    const view = await render(createElement(TokenWriterHarness, serverToken("镜头")));
    const initialValue = latest.value;
    expect(latest.isDirty).toBe(false);

    await view.rerender(createElement(TokenWriterHarness, serverToken("镜头")));
    expect(latest.value).toBe(initialValue);
    expect(latest.isDirty).toBe(false);
    expect(writes).toEqual([]);

    await view.rerender(createElement(TokenWriterHarness, serverToken("镜头推进")));
    expect(latest.value).toEqual([{ type: "text", text: "镜头推进" }]);
    expect(latest.isDirty).toBe(false);
    expect(writes).toEqual([]);
  });

  test("enqueueEntityWrites deduplicates, locks in ascending order, and serializes with single-entity writes", async () => {
    const order: string[] = [];
    const batchOneGate = createDeferred<void>();
    const batchOne = enqueueEntityWrites(["z-node", "a-node", "z-node", "m-node"], async () => {
      order.push("batch-1-start");
      await batchOneGate.promise;
      order.push("batch-1-end");
      return "done";
    });
    const batchTwo = enqueueEntityWrites(["m-node", "a-node"], async () => {
      order.push("batch-2");
    });
    const single = enqueueEntityWrite("z-node", async () => {
      order.push("single-z");
    });
    const singleM = enqueueEntityWrite("m-node", async () => {
      order.push("single-m");
    });

    try {
      await flushMicrotasks(4);
      expect(order).toEqual(["batch-1-start"]);
    } finally {
      batchOneGate.resolve(undefined);
    }
    await expect(batchOne).resolves.toBe("done");
    await Promise.all([batchTwo, single, singleM]);
    expect(order.slice(0, 2)).toEqual(["batch-1-start", "batch-1-end"]);
    expect(new Set(order.slice(2))).toEqual(new Set(["batch-2", "single-z", "single-m"]));
    expect(order.indexOf("batch-2")).toBeLessThan(order.indexOf("single-m"));

    await expect(enqueueEntityWrites([], async () => "empty")).resolves.toBe("empty");
  });
});
