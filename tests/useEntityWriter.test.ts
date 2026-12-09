import { act, createElement } from "react";
import { describe, expect, test } from "bun:test";
import {
  enqueueEntityWrite,
  flushAllEntityWriters,
  useEntityWriter,
  type EntityWriterResult,
} from "@/api/useEntityWriter";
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
      gates[1]!.reject(new Error("node: not found"));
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
        throw new Error("node: not found");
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
    expect(latest.error).toBe("节点已不存在");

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
    expect(latest.error).toBe("节点已不存在");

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
});
