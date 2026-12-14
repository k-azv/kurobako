import { describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MoreParameters } from "@/features/configuration/ConfigurationControls";
import { SortableReferenceSlot } from "@/features/configuration/configurationReferences";
import { setLocaleForTest } from "@/lib/i18n";
import type { InputMode, ModelCapabilities, Parameter } from "@/mygo";
import { click, flushMicrotasks, render } from "./helpers/dom";
import { makeInputMode, makeMediaPreview, nodeReferenceSlot } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const noop = () => {};

describe("generation panel bilingual rendering", () => {
  test("more parameters popover localizes headers, groups, and parameter controls on live switch", async () => {
    const promptOptimizer: Parameter = {
      key: "prompt_optimizer",
      kind: "toggle",
      default: "false",
      options: [{ value: "true" }, { value: "false" }],
      advanced: true,
      group: "expression",
      dynamic_options: false,
    };
    const format: Parameter = {
      key: "format",
      kind: "select",
      default: "mp3",
      options: [{ value: "mp3" }, { value: "wav" }],
      advanced: true,
      group: "output_spec",
      dynamic_options: false,
    };
    const mode: InputMode = makeInputMode({ id: "tts" });
    const model: ModelCapabilities = {
      id: "model",
      label: "Speech Model",
      provider_id: "provider",
      provider_name: "Provider",
      preset_id: "",
      protocol: "",
      node_kind: "audio",
      supports_cancel: false,
      modes: [mode],
      parameters: [promptOptimizer, format],
      constraints: [],
    };
    const groups = [
      { key: "expression", parameters: [promptOptimizer] },
      { key: "output_spec", parameters: [format] },
    ];
    function Harness() {
      const [params, setParams] = useState({ prompt_optimizer: "false", format: "mp3" });
      return (
        <MoreParameters
          audio
          groups={groups}
          modelName="speech-02-hd"
          model={model}
          mode={mode}
          params={params}
          parameterStates={{}}
          moreParametersSeverity="none"
          providerID="provider"
          modelID="model"
          suspended={false}
          readOnly={false}
          onChange={(key, value) => setParams((current) => ({ ...current, [key]: value }))}
        />
      );
    }
    await act(async () => {
      setLocaleForTest("en");
    });
    const view = await render(<Harness />);
    const trigger = view.byTestID("configuration-more-trigger");
    expect(trigger.getAttribute("aria-label")).toBe("More parameters");
    expect(trigger.getAttribute("title")).toBe("More parameters");
    await click(trigger);
    await flushMicrotasks();
    const popover = view.byTestID("configuration-more-popover");
    expect(popover.querySelector("header")?.textContent).toContain("More parameters");
    expect(
      [...popover.querySelectorAll('[data-testid="configuration-more-group-title"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(["Expression", "Output Specs"]);
    expect(
      popover
        .querySelector<HTMLButtonElement>(
          '[data-parameter-key="prompt_optimizer"] [role="switch"]',
        )
        ?.getAttribute("aria-label"),
    ).toBe("Prompt Optimizer");
    expect(
      popover.querySelector('[data-testid="configuration-more-label-format"]')?.textContent,
    ).toBe("Format");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(trigger.getAttribute("aria-label")).toBe("更多参数");
    expect(popover.querySelector("header")?.textContent).toContain("更多参数");
    expect(
      [...popover.querySelectorAll('[data-testid="configuration-more-group-title"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(["表达与优化", "输出规格"]);
    expect(
      popover
        .querySelector<HTMLButtonElement>(
          '[data-parameter-key="prompt_optimizer"] [role="switch"]',
        )
        ?.getAttribute("aria-label"),
    ).toBe("提示词优化");
    expect(
      popover.querySelector('[data-testid="configuration-more-label-format"]')?.textContent,
    ).toBe("格式");
  });

  test("reference slots localize captions, role labels, and accessible actions while truncating fixed role captions", async () => {
    await act(async () => {
      setLocaleForTest("en");
    });
    const fixedSlot = nodeReferenceSlot(
      "source-1",
      "asset-1",
      "first_frame",
      makeMediaPreview({ name: "hero.png" }),
    );
    const fixedView = await render(
      <TooltipProvider>
        <SortableReferenceSlot
          id="slot-fixed"
          number={1}
          slot={fixedSlot}
          kind="image"
          displayName="Hero Face"
          suspended={false}
          readOnly={false}
          roles={["first_frame", "reference"]}
          roleKinds={{ first_frame: ["image"], reference: ["image"] }}
          roleMeta={{ first_frame: { fixed: true }, reference: { fixed: false } }}
          orderedImageMode
          onRoleChange={noop}
          onRemove={noop}
        />
      </TooltipProvider>,
    );
    const fixedEl = fixedView.byTestID("reference-slot-1");
    const caption = fixedView.byTestID("reference-slot-1-caption");
    expect(fixedEl.getAttribute("aria-label")).toBe("Reference 1");
    expect(caption.textContent).toBe("First Frame");
    expect(caption.querySelector("span")?.className).toContain("truncate");
    expect(fixedView.byTestID("reference-slot-remove-1").getAttribute("aria-label")).toBe(
      "Remove reference 1",
    );
    expect(fixedView.byTestID("reference-slot-remove-1").getAttribute("title")).toBe(
      "Remove reference",
    );
    expect(fixedView.container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      "Canvas link reference",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(fixedEl.getAttribute("aria-label")).toBe("参考素材 1");
    expect(caption.textContent).toBe("首帧");
    expect(fixedView.byTestID("reference-slot-remove-1").getAttribute("aria-label")).toBe(
      "移除参考素材 1",
    );
    expect(fixedView.byTestID("reference-slot-remove-1").getAttribute("title")).toBe(
      "移除参考素材",
    );
    expect(fixedView.container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      "画布连线引用",
    );
    await fixedView.unmount();

    const roleView = await render(
      <SortableReferenceSlot
        id="slot-role"
        number={2}
        slot={nodeReferenceSlot(
          "source-2",
          "asset-2",
          "first_frame",
          makeMediaPreview({ name: "hero.png" }),
        )}
        kind="image"
        displayName="Hero Face"
        suspended={false}
        readOnly={false}
        roles={["first_frame", "reference"]}
        roleKinds={{ first_frame: ["image"], reference: ["image"] }}
        roleMeta={{ first_frame: { fixed: true }, reference: { fixed: false } }}
        orderedImageMode={false}
        onRoleChange={noop}
        onRemove={noop}
      />,
    );
    const roleTrigger = roleView.byTestID("reference-slot-2-role");
    expect(roleTrigger.getAttribute("aria-label")).toBe("参考素材 2 用途");
    expect(roleTrigger.className).toContain("[&>span]:truncate");
  });
});
