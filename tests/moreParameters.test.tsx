import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import type { Parameter, ParameterConstraint } from "@/mygo";
import type { FooterParameterGroup } from "@/features/configuration/draftHelpers";

const booleanOptions = [
  { value: "true", label: "开启" },
  { value: "false", label: "关闭" },
];

function toggle(key: string, label: string, defaultValue: string, group: string): Parameter {
  return {
    key,
    label,
    kind: "toggle",
    default: defaultValue,
    options: booleanOptions,
    advanced: true,
    group,
    dynamic_options: false,
  };
}

function select(
  key: string,
  label: string,
  defaultValue: string,
  options: Parameter["options"],
  group: string,
): Parameter {
  return {
    key,
    label,
    kind: "select",
    default: defaultValue,
    options,
    advanced: true,
    group,
    dynamic_options: false,
  };
}

const prompt = toggle("prompt_optimizer", "提示词优化", "false", "表达与优化");
const normalization = toggle("english_normalization", "英文规范化", "true", "表达与优化");
const format = select(
  "format",
  "格式",
  "mp3",
  [
    { value: "mp3", label: "MP3" },
    { value: "wav", label: "WAV" },
  ],
  "输出规格",
);

function group(label: string, parameters: Parameter[]): FooterParameterGroup {
  return { label, parameters };
}

async function renderMore(
  groups: FooterParameterGroup[],
  {
    constraints = [],
    readOnly = false,
  }: { constraints?: ParameterConstraint[]; readOnly?: boolean } = {},
) {
  const { createRoot } = await import("react-dom/client");
  const { MoreParameters } = await import("@/features/configuration/ConfigurationControls");
  function Harness() {
    const [params, setParams] = useState<Record<string, string>>({
      mode: "tts",
      prompt_optimizer: "false",
      english_normalization: "true",
      format: "mp3",
    });
    return (
      <MoreParameters
        groups={groups}
        modelName="speech-02-hd"
        constraints={constraints}
        params={params}
        providerID="provider"
        modelID="model"
        suspended={false}
        readOnly={readOnly}
        onChange={(key, value) => setParams((previous) => ({ ...previous, [key]: value }))}
      />
    );
  }
  const container = document.body.appendChild(document.createElement("div"));
  const testRoot = createRoot(container);
  await act(async () => testRoot.render(<Harness />));
  return {
    unmount: async () => {
      await act(async () => testRoot.unmount());
      container.remove();
    },
  };
}

async function openMore() {
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="更多参数"]')!.click(),
  );
}

function switchFor(key: string): HTMLButtonElement {
  const row = document.querySelector<HTMLElement>(`[data-parameter-key="${key}"]`);
  if (!row) throw new Error(`missing row ${key}`);
  const control = row.querySelector<HTMLButtonElement>('[role="switch"]');
  if (!control) throw new Error(`missing switch ${key}`);
  return control;
}

test("more parameters render grouped rows with a darkroom switch", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let rendered: Awaited<ReturnType<typeof renderMore>> | undefined;
  try {
    rendered = await renderMore([group("表达与优化", [prompt, normalization]), group("输出规格", [format])]);
    await openMore();
    const panel = document.querySelector('[data-testid="configuration-more-popover"]')!;
    expect(
      [...panel.querySelectorAll(".configuration-more-group-title")].map(
        (title) => title.textContent,
      ),
    ).toEqual(["表达与优化", "输出规格"]);
    expect(panel.querySelectorAll(".configuration-more-group")).toHaveLength(2);
    expect(panel.querySelector("header small")?.textContent).toBe("speech-02-hd");

    const promptSwitch = switchFor("prompt_optimizer");
    const normalizationSwitch = switchFor("english_normalization");
    expect(promptSwitch.getAttribute("aria-checked")).toBe("false");
    expect(normalizationSwitch.getAttribute("aria-checked")).toBe("true");
    expect(promptSwitch.getAttribute("aria-label")).toBe("提示词优化");
    expect(document.querySelector('button[aria-pressed]')).toBeNull();

    await act(async () => promptSwitch.click());
    expect(switchFor("prompt_optimizer").getAttribute("aria-checked")).toBe("true");
    await act(async () => switchFor("prompt_optimizer").click());
    expect(switchFor("prompt_optimizer").getAttribute("aria-checked")).toBe("false");

    const formatRow = panel.querySelector('[data-parameter-key="format"]')!;
    expect(formatRow.querySelector(".configuration-more-label")?.textContent).toBe("格式");
    const combobox = formatRow.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(combobox.textContent).toBe("MP3");
    await act(async () => combobox.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent === "WAV",
    )!;
    await act(async () => option.click());
    expect(formatRow.querySelector('[role="combobox"]')?.textContent).toBe("WAV");
  } finally {
    try {
      await rendered?.unmount();
    } finally {
      Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});

test("more parameters omit group titles for a single group", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let rendered: Awaited<ReturnType<typeof renderMore>> | undefined;
  try {
    rendered = await renderMore([group("生成优化", [prompt])]);
    await openMore();
    const panel = document.querySelector('[data-testid="configuration-more-popover"]')!;
    expect(panel.querySelectorAll(".configuration-more-group")).toHaveLength(1);
    expect(panel.querySelector(".configuration-more-group-title")).toBeNull();
    expect(switchFor("prompt_optimizer")).not.toBeNull();
  } finally {
    try {
      await rendered?.unmount();
    } finally {
      Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});

test("more parameter switches honor parameter constraints", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let rendered: Awaited<ReturnType<typeof renderMore>> | undefined;
  try {
    rendered = await renderMore([group("输出规格", [prompt])], {
      constraints: [
        {
          when_param: "mode",
          when_values: ["tts"],
          target_param: "prompt_optimizer",
          allowed_values: [],
          disabled: true,
          message: "当前模式下不可调整",
          severity: "error",
        },
      ],
    });
    await openMore();
    expect(switchFor("prompt_optimizer").disabled).toBe(true);
    expect(switchFor("prompt_optimizer").title).toBe("当前模式下不可调整");
  } finally {
    try {
      await rendered?.unmount();
    } finally {
      Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});
