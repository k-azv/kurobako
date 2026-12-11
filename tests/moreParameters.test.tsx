import { describe, expect, test } from "bun:test";
import { useState } from "react";
import { MoreParameters } from "@/features/configuration/ConfigurationControls";
import {
  resolveParameterConstraints,
  type FooterParameterGroup,
  type ParameterDiagnosticSeverity,
} from "@/features/configuration/configFormHelpers";
import type {
  InputMode,
  ModelCapabilities,
  Parameter,
  ParameterConstraint,
} from "@/mygo";
import { click, flushMicrotasks, render } from "./helpers/dom";

const boolOpts = [
  { value: "true", label: "开启" },
  { value: "false", label: "关闭" },
];
const toggle = (key: string, label: string, def: string, group: string): Parameter => ({
  key,
  label,
  kind: "toggle",
  default: def,
  options: boolOpts,
  advanced: true,
  group,
  dynamic_options: false,
});
const prompt = toggle("prompt_optimizer", "提示词优化", "false", "表达与优化");
const normalization = toggle("english_normalization", "英文规范化", "true", "表达与优化");
const modeParam: Parameter = {
  key: "mode",
  label: "模式",
  kind: "select",
  default: "tts",
  options: [{ value: "tts", label: "语音合成" }],
  advanced: true,
  group: "表达与优化",
  dynamic_options: false,
};
const format: Parameter = {
  key: "format",
  label: "格式",
  kind: "select",
  default: "mp3",
  options: [
    { value: "mp3", label: "MP3" },
    { value: "wav", label: "WAV" },
  ],
  advanced: true,
  group: "输出规格",
  dynamic_options: false,
};

const inputMode: InputMode = {
  id: "tts",
  label: "语音合成",
  roles: {},
  role_rules: {},
  role_meta: {},
  limits: {},
  parameter_overrides: {},
};

function makeModel(
  groups: FooterParameterGroup[],
  constraints: ParameterConstraint[],
): ModelCapabilities {
  return {
    id: "model",
    label: "模型",
    provider_id: "provider",
    provider_name: "服务商",
    preset_id: "",
    protocol: "",
    node_kind: "audio",
    supports_cancel: false,
    modes: [inputMode],
    parameters: [...groups.flatMap((group) => group.parameters), modeParam],
    constraints,
  };
}

async function renderMore(groups: FooterParameterGroup[], constraints: ParameterConstraint[] = []) {
  const model = makeModel(groups, constraints);
  function Harness() {
    const [params, setParams] = useState<Record<string, string>>({
      mode: "tts",
      prompt_optimizer: "false",
      english_normalization: "true",
      format: "mp3",
    });
    const parameterStates = Object.fromEntries(
      model.parameters.map((parameter) => [
        parameter.key,
        resolveParameterConstraints(model, inputMode, parameter, params).diagnostic,
      ]),
    );
    let moreParametersSeverity: ParameterDiagnosticSeverity = "none";
    for (const group of groups) {
      for (const parameter of group.parameters) {
        const severity = parameterStates[parameter.key]?.severity ?? "none";
        if (severity === "invalid") moreParametersSeverity = "invalid";
        else if (severity === "warning" && moreParametersSeverity === "none") {
          moreParametersSeverity = "warning";
        }
      }
    }
    return (
      <MoreParameters
        groups={groups}
        modelName="speech-02-hd"
        model={model}
        mode={inputMode}
        params={params}
        parameterStates={parameterStates}
        moreParametersSeverity={moreParametersSeverity}
        providerID="provider"
        modelID="model"
        suspended={false}
        readOnly={false}
        onChange={(key, value) => setParams((prev) => ({ ...prev, [key]: value }))}
      />
    );
  }
  const view = await render(<Harness />);
  await click(document.querySelector<HTMLButtonElement>('[aria-label="更多参数"]')!);
  return {
    ...view,
    panel: () => view.byTestID("configuration-more-popover"),
    switchFor: (key: string) =>
      document.querySelector<HTMLButtonElement>(`[data-parameter-key="${key}"] [role="switch"]`)!,
  };
}

describe("more parameters", () => {
  test("render grouped rows with a darkroom switch", async () => {
    const view = await renderMore([
      { label: "表达与优化", parameters: [prompt, normalization] },
      { label: "输出规格", parameters: [format] },
    ]);
    const panel = view.panel();
    expect(
      [...panel.querySelectorAll('[data-testid="configuration-more-group-title"]')].map(
        (el) => el.textContent,
      ),
    ).toEqual(["表达与优化", "输出规格"]);
    expect(panel.querySelectorAll('[data-testid="configuration-more-group"]')).toHaveLength(2);
    expect(panel.querySelector("header small")?.textContent).toBe("speech-02-hd");
    expect(view.switchFor("prompt_optimizer").getAttribute("aria-checked")).toBe("false");
    expect(view.switchFor("english_normalization").getAttribute("aria-checked")).toBe("true");
    expect(view.switchFor("prompt_optimizer").getAttribute("aria-label")).toBe("提示词优化");
    expect(document.querySelector("button[aria-pressed]")).toBeNull();

    await click(view.switchFor("prompt_optimizer"));
    expect(view.switchFor("prompt_optimizer").getAttribute("aria-checked")).toBe("true");
    await click(view.switchFor("prompt_optimizer"));
    expect(view.switchFor("prompt_optimizer").getAttribute("aria-checked")).toBe("false");

    const formatRow = panel.querySelector('[data-parameter-key="format"]')!;
    expect(formatRow.querySelector('[data-testid="configuration-more-label-format"]')?.textContent).toBe("格式");
    const combobox = formatRow.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(combobox.textContent).toBe("MP3");
    await click(combobox);
    await flushMicrotasks();
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (item) => item.textContent === "WAV",
      )!,
    );
    await flushMicrotasks();
    expect(formatRow.querySelector('[role="combobox"]')?.textContent).toBe("WAV");
  });

  test("omit group titles for a single group and honor parameter constraints", async () => {
    const single = await renderMore([{ label: "生成优化", parameters: [prompt] }]);
    expect(
      single.panel().querySelectorAll('[data-testid="configuration-more-group"]'),
    ).toHaveLength(1);
    expect(
      single.panel().querySelector('[data-testid="configuration-more-group-title"]'),
    ).toBeNull();
    expect(single.switchFor("prompt_optimizer")).not.toBeNull();
    await single.unmount();

    const constrained = await renderMore(
      [{ label: "输出规格", parameters: [prompt] }],
      [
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
    );
    expect([
      constrained.switchFor("prompt_optimizer").disabled,
      constrained.switchFor("prompt_optimizer").title,
    ]).toEqual([true, "当前模式下不可调整"]);
  });
});
