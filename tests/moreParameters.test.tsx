import { describe, expect, test } from "bun:test";
import { useState } from "react";
import { ConfigurationParameterPopover } from "@/features/configuration/ConfigurationControls";
import type { EvaluatedParam } from "@/mygo";
import { click, flushMicrotasks, render } from "./helpers/dom";
import { makeEvaluatedParam } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const toggle = (key: string, label: string, def: string, group: string): EvaluatedParam =>
  makeEvaluatedParam({
    key,
    kind: "toggle",
    placement: "popover",
    group,
    fallback_label: label,
    effective_value: def,
    default_value: def,
    options: [
      { value: "true", disabled: false },
      { value: "false", disabled: false },
    ],
  });

const select = (
  key: string,
  def: string,
  group: string,
  options: string[],
): EvaluatedParam =>
  makeEvaluatedParam({
    key,
    kind: "select",
    placement: "popover",
    group,
    effective_value: def,
    default_value: def,
    options: options.map((value) => ({ value, disabled: false })),
  });

async function renderPopover(parameters: EvaluatedParam[]) {
  function Harness() {
    const [values, setValues] = useState<Record<string, string>>(
      Object.fromEntries(parameters.map((parameter) => [parameter.key, parameter.effective_value])),
    );
    return (
      <ConfigurationParameterPopover
        parameters={parameters.map((parameter) => ({
          ...parameter,
          effective_value: values[parameter.key] ?? parameter.effective_value,
        }))}
        providerID="provider"
        modelID="model"
        suspended={false}
        readOnly={false}
        onChange={(key, value) => setValues((current) => ({ ...current, [key]: value }))}
        trigger={
          <button type="button" data-testid="configuration-parameters-trigger">
            参数
          </button>
        }
      />
    );
  }
  const view = await render(<Harness />);
  await click(view.byTestID("configuration-parameters-trigger"));
  await flushMicrotasks();
  return {
    ...view,
    panel: () => view.byTestID("configuration-parameter-popover"),
    switchFor: (key: string) =>
      document.querySelector<HTMLButtonElement>(
        `[data-parameter-key="${key}"] [role="switch"]`,
      )!,
  };
}

describe("parameter popover", () => {
  test("renders grouped rows with darkroom switches and select controls", async () => {
    const view = await renderPopover([
      toggle("english_normalization", "English Normalization", "true", "expression"),
      select("audio_format", "mp3", "output_spec", ["mp3", "wav"]),
    ]);
    const panel = view.panel();
    expect(
      [...panel.querySelectorAll('[data-testid="configuration-more-group-title"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(["表达与优化", "输出规格"]);
    expect(panel.querySelectorAll('[data-testid="configuration-more-group"]')).toHaveLength(2);
    expect(view.switchFor("english_normalization").getAttribute("aria-checked")).toBe("true");
    expect(view.switchFor("english_normalization").getAttribute("aria-label")).toBe(
      "English Normalization",
    );
    const toggleLabel = panel.querySelector<HTMLLabelElement>(
      '[data-testid="configuration-more-label-english_normalization"]',
    )!;
    expect(toggleLabel.htmlFor).toBe(view.switchFor("english_normalization").id);
    await click(view.switchFor("english_normalization"));
    expect(view.switchFor("english_normalization").getAttribute("aria-checked")).toBe("false");

    const formatRow = panel.querySelector('[data-parameter-key="audio_format"]')!;
    const formatLabel = formatRow.querySelector<HTMLLabelElement>(
      '[data-testid="configuration-more-label-audio_format"]',
    )!;
    expect(formatLabel.textContent).toBe("音频格式");
    const combobox = formatRow.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(formatLabel.htmlFor).toBe(combobox.id);
    expect(combobox.textContent).toBe("mp3");
    await click(combobox);
    await flushMicrotasks();
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (item) => item.textContent === "wav",
      )!,
    );
    await flushMicrotasks();
    expect(formatRow.querySelector('[role="combobox"]')?.textContent).toBe("wav");
  });

  test("omits group titles for a single group and exposes locked and constraint-disabled states", async () => {
    const single = await renderPopover([
      toggle("prompt_optimizer", "Prompt Optimizer", "false", "generate_optimization"),
    ]);
    expect(single.panel().querySelectorAll('[data-testid="configuration-more-group"]')).toHaveLength(
      1,
    );
    expect(single.panel().querySelector('[data-testid="configuration-more-group-title"]')).toBeNull();
    await single.unmount();

    const locked = makeEvaluatedParam({
      key: "aspect_ratio",
      kind: "select",
      placement: "popover",
      group: "output_spec",
      effective_value: "adaptive",
      default_value: "adaptive",
      locked: true,
      lock_source_code: "follow_first_frame",
      lock_source_fallback_label: "Follow first frame",
      options: [
        { value: "adaptive", disabled: false },
        { value: "16:9", disabled: false },
      ],
    });
    const constrained = makeEvaluatedParam({
      key: "duration",
      kind: "select",
      placement: "popover",
      group: "output_spec",
      effective_value: "15",
      default_value: "5",
      severity: "invalid",
      disabled_reason_code: "duration_2k",
      disabled_reason_params: {},
      options: [
        { value: "5", disabled: false },
        {
          value: "15",
          disabled: true,
          disabled_reason_code: "duration_2k",
          disabled_reason_params: {},
        },
      ],
      issues: [{ severity: "error", code: "duration_2k", field: "params.duration" }],
    });
    const stateful = await renderPopover([locked, constrained]);
    const aspectRow = stateful.panel().querySelector('[data-parameter-key="aspect_ratio"]')!;
    expect(aspectRow.getAttribute("data-locked")).toBe("true");
    expect(
      aspectRow.querySelector('[data-testid="configuration-lock-source-aspect_ratio"]')?.textContent,
    ).toBe("跟随首帧");
    expect(aspectRow.querySelector<HTMLButtonElement>('[role="combobox"]')?.disabled).toBe(true);

    const durationRow = stateful.panel().querySelector('[data-parameter-key="duration"]')!;
    expect(durationRow.getAttribute("data-param-state")).toBe("invalid");
    const durationSelect = durationRow.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(durationSelect.title).toBe("2K 分辨率下时长仅支持 5、8、10 秒");
    await click(durationSelect);
    await flushMicrotasks();
    const disabledOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent === "15 秒",
    )!;
    expect(disabledOption.getAttribute("aria-disabled")).toBe("true");
  });
});
