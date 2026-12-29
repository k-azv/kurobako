import { afterEach, beforeEach, setDefaultTimeout } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { resetFailedEntityWrites } from "@/api/useEntityWriter";

// Bun 1.4.4 忽略 bunfig.toml 的 [test].timeout 并退回 5000ms 默认值，必须在 preload 中显式设定
setDefaultTimeout(15_000);

type CleanupCallback = () => Promise<void> | void;

const originalRegister = GlobalRegistrator.register.bind(GlobalRegistrator);
const pendingCleanups = new Set<CleanupCallback>();
const afterEachCleanups = new Set<CleanupCallback>();
let patchedElementAnimate = false;
let patchedDomInspect = false;

// Happy-DOM 节点挂有循环 parentNode、listeners Map 与 React Fiber 引用，
// 断言失败时 Bun 默认递归展开会输出上百 MB 文本并阻塞进程，这里收敛为单行摘要
function patchHappyDomInspect(): void {
  if (patchedDomInspect) return;
  const inspectSymbol = Symbol.for("nodejs.util.inspect.custom");
  const defineInspect = (
    ctor: { prototype?: object } | undefined,
    formatter: (value: unknown) => string,
  ) => {
    if (!ctor?.prototype) return;
    Object.defineProperty(ctor.prototype, inspectSymbol, {
      configurable: true,
      enumerable: false,
      value() {
        return formatter(this);
      },
    });
  };
  if (typeof Node !== "undefined") {
    defineInspect(Node, (value) => {
      const node = value as {
        nodeType?: number;
        tagName?: string;
        id?: string;
        className?: unknown;
        textContent?: string | null;
        getAttribute?: (name: string) => string | null;
      };
      if (node.nodeType === 1) {
        const tag = String(node.tagName ?? "element").toLowerCase();
        const id = node.id ? `#${node.id}` : "";
        const testId = node.getAttribute?.("data-testid");
        const role = node.getAttribute?.("role");
        const attrs = [testId ? `data-testid="${testId}"` : "", role ? `role="${role}"` : ""]
          .filter(Boolean)
          .join(" ");
        return `<${tag}${id}${attrs ? ` ${attrs}` : ""}>`;
      }
      if (node.nodeType === 3) {
        const text = String(node.textContent ?? "").slice(0, 40);
        return `#text(${JSON.stringify(text)})`;
      }
      return `[DOMNode type=${String(node.nodeType ?? "?")}]`;
    });
    patchedDomInspect = true;
  }
  if (typeof Window !== "undefined") {
    defineInspect(Window, () => "[HappyDOM Window]");
  }
  if (typeof Event !== "undefined") {
    defineInspect(Event, (value) => {
      const event = value as { type?: string };
      return `[Event type=${String(event.type ?? "?")}]`;
    });
  }
}

function patchHappyDomAnimation(): void {
  if (patchedElementAnimate || typeof Element === "undefined") return;
  const originalAnimate = Element.prototype.animate;
  if (typeof originalAnimate !== "function") return;
  patchedElementAnimate = true;
  // Happy-DOM 在 Animation 构造时即创建未挂载 catch 的 finished Promise，
  // motion-dom 仅监听 onfinish 并在中断时调用 cancel()，会触发 Bun 的 unhandled rejection 误报
  Element.prototype.animate = function (...args) {
    const animation = originalAnimate.apply(this, args);
    animation.finished.catch(() => {});
    return animation;
  };
}

function ensureDomRegistered(): void {
  if (!GlobalRegistrator.isRegistered) {
    originalRegister();
  }
  patchHappyDomInspect();
  patchHappyDomAnimation();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
}

function resetDomState(): void {
  if (typeof document !== "undefined" && document.body) {
    document.body.innerHTML = "";
    document.getSelection()?.removeAllRanges();
  }
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.focusModality;
  }
  if (typeof localStorage !== "undefined") {
    localStorage.clear();
  }
  if (typeof sessionStorage !== "undefined") {
    sessionStorage.clear();
  }
  // Happy-DOM 的 getBoundingClientRect 定义在 Element.prototype 上，清除子类残留自有属性以免跨文件遮蔽
  if (typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "getBoundingClientRect")) {
    Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
  }
  if (typeof SVGElement !== "undefined" && Object.hasOwn(SVGElement.prototype, "getBoundingClientRect")) {
    Reflect.deleteProperty(SVGElement.prototype, "getBoundingClientRect");
  }
}

// 必须在任何 react-dom/client 静态导入前注册 Happy-DOM，否则 React 初始化时会把 canUseDOM 判定为 false
ensureDomRegistered();

GlobalRegistrator.register = () => {
  ensureDomRegistered();
};

GlobalRegistrator.unregister = async () => {
  resetDomState();
  ensureDomRegistered();
};

export function registerCleanup(cleanup: CleanupCallback): () => void {
  pendingCleanups.add(cleanup);
  return () => {
    pendingCleanups.delete(cleanup);
  };
}

export function registerAfterEachCleanup(cleanup: CleanupCallback): () => void {
  afterEachCleanups.add(cleanup);
  return () => {
    afterEachCleanups.delete(cleanup);
  };
}

export async function runRegisteredCleanups(): Promise<void> {
  const cleanups = Array.from(pendingCleanups).reverse();
  pendingCleanups.clear();
  for (const cleanup of cleanups) {
    await cleanup();
  }
}

beforeEach(() => {
  ensureDomRegistered();
});

afterEach(async () => {
  await runRegisteredCleanups();
  for (const cleanup of Array.from(afterEachCleanups).reverse()) {
    afterEachCleanups.delete(cleanup);
    await cleanup();
  }
  resetFailedEntityWrites();
  resetDomState();
});
