import { describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfigurationParameterPopover } from "@/features/configuration/ConfigurationControls";
import { SortableReferenceSlot } from "@/features/configuration/configurationReferences";
import { setLocaleForTest } from "@/lib/i18n";
import type { EvaluatedParam } from "@/mygo";
import { click, flushMicrotasks, render } from "./helpers/dom";
import { makeEvaluatedParam, makeMediaPreview, nodeReferenceSlot } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const noop = () => {};

describe("generation panel bilingual rendering", () => {
  test("parameter popover localizes headers, groups, and parameter controls on live switch", async () => {
    const expansion: EvaluatedParam = makeEvaluatedParam({
      key: "prompt_expansion_mode",
      kind: "select",
      placement: "popover",
      group: "expression",
      fallback_label: "Prompt Expansion",
      effective_value: "balanced",
      default_value: "balanced",
      options: [
        { value: "disabled", disabled: false },
        { value: "balanced", disabled: false },
        { value: "quality", disabled: false },
      ],
    });
    const format: EvaluatedParam = makeEvaluatedParam({
      key: "audio_format",
      kind: "select",
      placement: "popover",
      group: "output_spec",
      effective_value: "mp3",
      default_value: "mp3",
      options: [
        { value: "mp3", disabled: false },
        { value: "wav", disabled: false },
      ],
    });
    function Harness() {
      const [params, setParams] = useState<Record<string, string>>({
        prompt_expansion_mode: "balanced",
        audio_format: "mp3",
      });
      const parameters = [expansion, format].map((parameter) => ({
        ...parameter,
        effective_value: params[parameter.key] ?? parameter.effective_value,
      }));
      return (
        <ConfigurationParameterPopover
          parameters={parameters}
          providerID="provider"
          modelID="model"
          suspended={false}
          readOnly={false}
          onChange={(key, value) => setParams((current) => ({ ...current, [key]: value }))}
          trigger={
            <button type="button" data-testid="configuration-parameters-trigger">
              参数
            </button>
          }
        />
      );
    }
    await act(async () => {
      setLocaleForTest("en");
    });
    const view = await render(<Harness />);
    const trigger = view.byTestID("configuration-parameters-trigger");
    await click(trigger);
    await flushMicrotasks();
    const popover = view.byTestID("configuration-parameter-popover");
    expect(popover.querySelector("header")?.textContent).toContain("Parameters");
    expect(
      [...popover.querySelectorAll('[data-testid="configuration-more-group-title"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(["Expression", "Output Specs"]);
    expect(
      popover.querySelector('[data-testid="configuration-more-label-prompt_expansion_mode"]')?.textContent,
    ).toBe("Prompt Expansion");
    expect(
      popover.querySelector('[data-testid="configuration-more-label-audio_format"]')?.textContent,
    ).toBe("Audio format");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(popover.querySelector("header")?.textContent).toContain("参数");
    expect(
      [...popover.querySelectorAll('[data-testid="configuration-more-group-title"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(["表达与优化", "输出规格"]);
    expect(
      popover.querySelector('[data-testid="configuration-more-label-prompt_expansion_mode"]')?.textContent,
    ).toBe("Prompt Expansion");
    expect(
      popover.querySelector('[data-testid="configuration-more-label-audio_format"]')?.textContent,
    ).toBe("音频格式");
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
