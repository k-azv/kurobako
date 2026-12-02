import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import type { Parameter } from "@/mygo";

test("more parameters toggle booleans directly and retain the select for other parameters", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let root: Root | undefined;

  try {
    const { createRoot } = await import("react-dom/client");
    const { MoreParameters } = await import("@/features/configuration/ConfigurationControls");
    const booleanOptions = [
      { value: "true", label: "开启" },
      { value: "false", label: "关闭" },
    ];
    const parameters: Parameter[] = [
      {
        key: "prompt_optimizer",
        label: "提示词优化",
        kind: "toggle",
        default: "false",
        options: booleanOptions,
        advanced: true,
        dynamic_options: false,
      },
      {
        key: "resolution",
        label: "分辨率",
        kind: "select",
        default: "768P",
        options: [
          { value: "768P", label: "768P" },
          { value: "1080P", label: "1080P" },
        ],
        advanced: false,
        dynamic_options: false,
      },
      {
        key: "fast_pretreatment",
        label: "快速预处理",
        kind: "toggle",
        default: "true",
        options: booleanOptions,
        advanced: true,
        dynamic_options: false,
      },
    ];

    function Harness() {
      const [params, setParams] = useState<Record<string, string>>({});
      return (
        <MoreParameters
          parameters={parameters}
          constraints={[]}
          params={params}
          providerID="provider"
          modelID="model"
          suspended={false}
          readOnly={false}
          onChange={(key, value) => setParams((previous) => ({ ...previous, [key]: value }))}
        />
      );
    }

    const testRoot = createRoot(document.body.appendChild(document.createElement("div")));
    root = testRoot;
    await act(async () => testRoot.render(<Harness />));
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="更多参数"]')!.click(),
    );

    const panel = document.querySelector('[data-testid="configuration-more-popover"]')!;
    const prompt = panel.querySelector<HTMLButtonElement>('button[aria-label="提示词优化"]')!;
    const fast = panel.querySelector<HTMLButtonElement>('button[aria-label="快速预处理"]')!;
    expect(prompt.type).toBe("button");
    expect(panel.querySelector('[data-parameter-key="prompt_optimizer"]')?.textContent).toBe(
      "提示词优化",
    );
    expect(panel.querySelector('[data-parameter-key="fast_pretreatment"]')?.textContent).toBe(
      "快速预处理",
    );
    expect(prompt.getAttribute("aria-pressed")).toBe("false");
    expect(fast.getAttribute("aria-pressed")).toBe("true");

    await act(async () => prompt.click());
    expect(prompt.getAttribute("aria-pressed")).toBe("true");
    expect(fast.getAttribute("aria-pressed")).toBe("true");
    await act(async () => prompt.click());
    expect(prompt.getAttribute("aria-pressed")).toBe("false");

    const row = panel.querySelector('[data-parameter-key="resolution"]')!;
    const resolution = row.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(row.querySelector(".configuration-more-label")?.textContent).toBe("分辨率");
    expect(resolution.getAttribute("aria-label")).toBe("分辨率");
    expect(resolution.textContent).toBe("768P");
    expect(resolution.hasAttribute("aria-pressed")).toBe(false);
    await act(async () => resolution.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent === "1080P",
    )!;
    await act(async () => option.click());
    expect(resolution.textContent).toBe("1080P");
    expect(prompt.getAttribute("aria-pressed")).toBe("false");
    expect(fast.getAttribute("aria-pressed")).toBe("true");
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});
