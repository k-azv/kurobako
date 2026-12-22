import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "./helpers/dom";
import { VolumeControl } from "../src/components/shared/VolumeControl";
import { Chip } from "../src/components/ui/chip";
import { ComboboxRoot, ComboboxTrigger } from "../src/components/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../src/components/ui/dialog";
import { Tabs, TabsList, TabsTab } from "../src/components/ui/tabs";
import { Divider } from "../src/components/ui/divider";
import { Ellipsis } from "../src/components/ui/icons";
import { InputWell, TextAreaWell } from "../src/components/ui/input-well";
import { MediaFrame } from "../src/components/ui/media-frame";
import { Popover, PopoverTrigger } from "../src/components/ui/popover";
import { Select, SelectTrigger } from "../src/components/ui/select";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "../src/components/ui/slider";
import { Surface } from "../src/components/ui/surface";

describe("UI primitives", () => {
  test("Surface renders semantic element, variant, rim, and radius classes", async () => {
    const view = await render(
      <div>
        <Surface
          as="section"
          variant="hud"
          rim="focused"
          radius="pill"
          data-testid="surface-hud-focused"
          aria-label="状态浮层"
        >
          聚焦
        </Surface>
        <Surface variant="hud" rim="resting" radius="pill" data-testid="surface-hud-resting">
          静息
        </Surface>
        <Surface variant="hud" rim="none" radius="pill" data-testid="surface-hud-none">
          无描边
        </Surface>
      </div>,
    );

    const focused = view.byTestID<HTMLElement>("surface-hud-focused");
    expect(focused.tagName).toBe("SECTION");
    expect(focused.getAttribute("aria-label")).toBe("状态浮层");
    expect(focused.className).toContain("bg-glass-hud");
    expect(focused.className).toContain("ui-surface-hud--focused");
    expect(focused.className).not.toContain("ring-1");
    expect(focused.className).toContain("rounded-pill");

    const resting = view.byTestID<HTMLElement>("surface-hud-resting");
    expect(resting.className).toContain("ui-surface-hud");
    expect(resting.className).not.toContain("ui-surface-hud--focused");
    expect(resting.className).not.toContain("ring-1");

    const none = view.byTestID<HTMLElement>("surface-hud-none");
    expect(none.className).toContain("shadow-hud-pill");
    expect(none.className).not.toContain("ui-surface-hud");
    expect(none.className).not.toContain("ring-1");
  });

  test("InputWell and TextAreaWell support plain inputs, leading/trailing adornments, and radius merging", async () => {
    const view = await render(
      <div>
        <InputWell
          aria-label="项目搜索"
          placeholder="搜索项目"
          radius="pill"
          leading={<span data-testid="search-icon">S</span>}
          trailing={<button type="button">清除</button>}
        />
        <InputWell aria-label="纯输入框" radius="xs" />
        <InputWell aria-label="数值前置槽" leading={0} />
        <InputWell aria-label="数值后置槽" trailing={0} />
        <InputWell
          aria-label="忽略布尔空槽"
          leading={false}
          trailing={null}
          data-testid="ignored-adornments"
        />
        <TextAreaWell aria-label="提示词输入" radius="lg" />
      </div>,
    );

    const searchInput = view.byRole<HTMLInputElement>("textbox", "项目搜索");
    expect(searchInput.closest(".ui-input-well")?.className).toContain("rounded-pill");
    expect(view.byTestID("search-icon").textContent).toBe("S");

    const plainInput = view.byRole<HTMLInputElement>("textbox", "纯输入框");
    expect(plainInput.className).toContain("bg-input");
    expect(plainInput.className).toContain("rounded-xs");

    const zeroLeading = view.byRole<HTMLInputElement>("textbox", "数值前置槽");
    const zeroLeadingWell = zeroLeading.closest(".ui-input-well");
    expect(zeroLeadingWell).not.toBeNull();
    expect(zeroLeadingWell?.textContent).toBe("0");

    const zeroTrailing = view.byRole<HTMLInputElement>("textbox", "数值后置槽");
    const zeroTrailingWell = zeroTrailing.closest(".ui-input-well");
    expect(zeroTrailingWell).not.toBeNull();
    expect(zeroTrailingWell?.textContent).toBe("0");

    const ignoredInput = view.byTestID<HTMLInputElement>("ignored-adornments");
    expect(ignoredInput.closest(".ui-input-well")).toBeNull();

    const textarea = view.byRole<HTMLTextAreaElement>("textbox", "提示词输入");
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea.className).toContain("rounded-lg");
  });

  test("Chip renders static badges and interactive buttons with tabular numbers", async () => {
    const view = await render(
      <div>
        <Chip variant="done" tabular data-testid="timecode-chip">
          00:12
        </Chip>
        <Chip variant="parameter" interactive>
          1080p
        </Chip>
        <Chip variant="parameter" interactive disabled>
          已禁用操作
        </Chip>
      </div>,
    );

    const badge = view.byTestID("timecode-chip");
    expect(badge.tagName).toBe("SPAN");
    expect(badge.className).toContain("bg-status-done-soft");
    expect(badge.className).toContain("font-mono");
    expect(badge.className).toContain("tabular-nums");

    const button = view.byRole<HTMLButtonElement>("button", "1080p");
    expect(button.tagName).toBe("BUTTON");
    expect(button.type).toBe("button");
    expect(button.className).toContain("bg-well");
    expect(button.className).toContain("hover:not-disabled:bg-interactive-hover");
    expect(button.className).not.toContain(" hover:bg-interactive-hover");

    const disabledButton = view.byRole<HTMLButtonElement>("button", "已禁用操作");
    expect(disabledButton.disabled).toBe(true);
    expect(disabledButton.className).toContain("hover:not-disabled:bg-interactive-hover");
  });

  test("MediaFrame renders phrasing span variant and pointer-events-none rim overlay", async () => {
    const view = await render(
      <div>
        <MediaFrame data-testid="media-outer" mediaFocus="outer" radius="sm" tabIndex={0}>
          <img alt="预览" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
        </MediaFrame>
        <MediaFrame data-testid="media-plain" mediaFocus="none" rim={false} radius="md">
          <span>空帧</span>
        </MediaFrame>
        <button type="button" data-testid="media-button">
          <MediaFrame as="span" data-testid="media-span" radius="md">
            <img alt="按钮缩略图" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
          </MediaFrame>
        </button>
      </div>,
    );

    const outer = view.byTestID("media-outer");
    expect(outer.tagName).toBe("DIV");
    expect(outer.getAttribute("data-media-focus")).toBe("outer");
    expect(outer.className).toContain("rounded-sm");
    expect(outer.className).not.toContain("ring-rim-resting");
    const outerRim = outer.querySelector(".ui-media-frame-rim");
    expect(outerRim).not.toBeNull();
    expect(outerRim?.tagName).toBe("SPAN");
    expect(outerRim?.getAttribute("aria-hidden")).toBe("true");
    expect(outerRim?.className).toContain("pointer-events-none");
    expect(outerRim?.className).toContain("ring-rim-resting");

    const plain = view.byTestID("media-plain");
    expect(plain.getAttribute("data-media-focus")).toBeNull();
    expect(plain.className).toContain("rounded-md");
    expect(plain.querySelector(".ui-media-frame-rim")).toBeNull();

    const spanFrame = view.byTestID("media-span");
    expect(spanFrame.tagName).toBe("SPAN");
    expect(spanFrame.className).toContain("block");
    expect(spanFrame.querySelector("div")).toBeNull();
    expect(spanFrame.querySelector(".ui-media-frame-rim")?.tagName).toBe("SPAN");
  });

  test("Divider exposes separator role and orientation", async () => {
    const view = await render(
      <div>
        <Divider data-testid="div-h" />
        <Divider orientation="vertical" data-testid="div-v" />
      </div>,
    );

    const horizontal = view.byTestID("div-h");
    expect(horizontal.getAttribute("role")).toBe("separator");
    expect(horizontal.getAttribute("aria-orientation")).toBe("horizontal");
    expect(horizontal.className).toContain("h-px");

    const vertical = view.byTestID("div-v");
    expect(vertical.getAttribute("role")).toBe("separator");
    expect(vertical.getAttribute("aria-orientation")).toBe("vertical");
    expect(vertical.className).toContain("w-px");
  });

  test("Slider wraps Base UI slider with ui-slider-* hooks and accessible thumb", async () => {
    const view = await render(
      <Slider min={0} max={100} defaultValue={40}>
        <SliderControl data-testid="slider-control">
          <SliderTrack data-testid="slider-track">
            <SliderIndicator data-testid="slider-indicator" />
            <SliderThumb aria-label="音量滑块" />
          </SliderTrack>
        </SliderControl>
      </Slider>,
    );

    expect(view.byTestID("slider-control").className).toContain("ui-slider-control");
    expect(view.byTestID("slider-track").className).toContain("ui-slider-track");
    expect(view.byTestID("slider-indicator").className).toContain("ui-slider-indicator");
    const thumb = view.container.querySelector<HTMLInputElement>(
      'input[type="range"][aria-label="音量滑块"]',
    );
    expect(thumb).not.toBeNull();
    expect(thumb?.getAttribute("aria-valuenow")).toBe("40");
  });

  test("VolumeControl relies on ui-slider-indicator without redundant volume-fill classes", async () => {
    const view = await render(<VolumeControl variant="horizontal" testID="vol" />);
    const track = view.byTestID("vol").querySelector(".ui-slider-track");
    const indicator = track?.querySelector(".ui-slider-indicator");
    expect(indicator).not.toBeNull();
    expect(indicator?.className).not.toContain("volume-fill");
  });

  test("PopoverTrigger and ComboboxSearch keep open-state cascade and keyboard focus rings in ui-primitives.css", async () => {
    const view = await render(
      <Popover open>
        <PopoverTrigger className="bg-glass-hud text-ink-secondary" data-testid="pop-trigger">
          任务
        </PopoverTrigger>
      </Popover>,
    );
    expect(view.byTestID("pop-trigger").hasAttribute("data-popup-open")).toBe(true);

    const css = readFileSync(join(import.meta.dir, "../src/styles/ui-primitives.css"), "utf8");
    expect(css).toContain(
      ':where(:root[data-focus-modality="keyboard"]) .ui-combobox-search:has(.ui-combobox-input:focus)',
    );
    expect(css).toContain(
      '.ui-popover-trigger[data-popup-open]:not(.bg-accent, [data-param-state="warning"])',
    );
    expect(css).toContain(".ui-checkbox[data-disabled]:not([data-checked], [data-indeterminate])");
    expect(css).not.toContain(".volume-fill {");
    expect(css).not.toContain(".volume-track {");
  });

  test("Dialog renders nested dialog backdrops after the parent viewport in portal order", async () => {
    const view = await render(
      <Dialog open>
        <DialogContent data-testid="dialog-outer">
          <DialogTitle>Outer</DialogTitle>
          <Dialog open>
            <DialogContent data-testid="dialog-inner">
              <DialogTitle>Inner</DialogTitle>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>,
    );
    expect(view.byTestID("dialog-outer")).toBeDefined();
    expect(view.byTestID("dialog-inner")).toBeDefined();

    const backdrops = Array.from(document.querySelectorAll(".ui-dialog-backdrop"));
    const viewports = Array.from(document.querySelectorAll(".ui-dialog-viewport"));
    expect(backdrops).toHaveLength(2);
    expect(viewports).toHaveLength(2);
    expect(
      viewports[0]!.compareDocumentPosition(backdrops[1]!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      backdrops[1]!.compareDocumentPosition(viewports[1]!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const nestedRule =
      ".ui-dialog-portal:has(> .ui-dialog-backdrop:not([hidden])) ~ .ui-dialog-portal > .ui-dialog-backdrop, .ui-dialog-portal .ui-dialog-portal > .ui-dialog-backdrop";
    for (const backdrop of backdrops) {
      expect(backdrop.closest(".ui-dialog-portal")).not.toBeNull();
    }
    expect(backdrops[0]!.matches(nestedRule)).toBe(false);
    expect(backdrops[1]!.matches(nestedRule)).toBe(true);

    await view.unmount();

    const siblingView = await render(
      <>
        <Dialog open>
          <DialogContent data-testid="dialog-sibling-a">
            <DialogTitle>Sibling A</DialogTitle>
          </DialogContent>
        </Dialog>
        <Dialog open>
          <DialogContent data-testid="dialog-sibling-b">
            <DialogTitle>Sibling B</DialogTitle>
          </DialogContent>
        </Dialog>
      </>,
    );
    expect(siblingView.byTestID("dialog-sibling-a")).toBeDefined();
    expect(siblingView.byTestID("dialog-sibling-b")).toBeDefined();
    const siblingBackdrops = Array.from(document.querySelectorAll(".ui-dialog-backdrop"));
    expect(siblingBackdrops).toHaveLength(2);
    expect(siblingBackdrops[0]!.matches(nestedRule)).toBe(false);
    expect(siblingBackdrops[1]!.matches(nestedRule)).toBe(true);
  });

  test("Dialog size variants, DialogHeader close button, and segmented TabsList expose expected classes", async () => {
    const view = await render(
      <div>
        <Dialog open>
          <DialogContent size="compact" data-testid="dialog-compact">
            <DialogHeader closeLabel="关闭">
              <DialogTitle>Compact</DialogTitle>
            </DialogHeader>
          </DialogContent>
        </Dialog>
        <Dialog open>
          <DialogContent size="wide" data-testid="dialog-wide">
            <DialogTitle>Wide</DialogTitle>
          </DialogContent>
        </Dialog>
        <Dialog open>
          <DialogContent size="stage" data-testid="dialog-stage">
            <DialogTitle>Stage</DialogTitle>
          </DialogContent>
        </Dialog>
        <Tabs defaultValue="a">
          <TabsList variant="segmented" data-testid="tabs-segmented">
            <TabsTab value="a">A</TabsTab>
            <TabsTab value="b">B</TabsTab>
          </TabsList>
        </Tabs>
      </div>,
    );

    expect(view.byTestID("dialog-compact").className).toContain("ui-dialog--compact");
    expect(view.byTestID("dialog-wide").className).toContain("ui-dialog--wide");
    expect(view.byTestID("dialog-stage").className).toContain("ui-dialog--stage");
    expect(view.byRole("button", "关闭").className).toContain("ui-dialog-close");
    expect(view.byTestID("tabs-segmented").className).toContain("ui-tabs-list--segmented");
  });

  test("SelectTrigger and ComboboxTrigger default to rect shape and opt into pill modifier", async () => {
    const view = await render(
      <div>
        <Select defaultValue="a">
          <SelectTrigger data-testid="select-rect">A</SelectTrigger>
        </Select>
        <Select defaultValue="a">
          <SelectTrigger shape="pill" data-testid="select-pill">
            A
          </SelectTrigger>
        </Select>
        <ComboboxRoot>
          <ComboboxTrigger data-testid="combobox-rect">B</ComboboxTrigger>
        </ComboboxRoot>
        <ComboboxRoot>
          <ComboboxTrigger shape="pill" data-testid="combobox-pill">
            B
          </ComboboxTrigger>
        </ComboboxRoot>
      </div>,
    );

    expect(view.byTestID("select-rect").className).toContain("ui-select-trigger");
    expect(view.byTestID("select-rect").className).not.toContain("ui-select-trigger--pill");
    expect(view.byTestID("select-pill").className).toContain("ui-select-trigger");
    expect(view.byTestID("select-pill").className).toContain("ui-select-trigger--pill");

    expect(view.byTestID("combobox-rect").className).toContain("ui-combobox-trigger");
    expect(view.byTestID("combobox-rect").className).not.toContain("ui-combobox-trigger--pill");
    expect(view.byTestID("combobox-pill").className).toContain("ui-combobox-trigger");
    expect(view.byTestID("combobox-pill").className).toContain("ui-combobox-trigger--pill");
  });

  test("Ellipsis stays static on button hover by default instead of playing the loading-like dot animation", async () => {
    const view = await render(
      <div>
        <button type="button" data-testid="ellipsis-default-btn">
          <Ellipsis size={15} />
        </button>
        <button type="button" data-testid="ellipsis-auto-btn">
          <Ellipsis size={15} trigger="auto" />
        </button>
      </div>,
    );

    const defaultBtn = view.byTestID<HTMLButtonElement>("ellipsis-default-btn");
    const autoBtn = view.byTestID<HTMLButtonElement>("ellipsis-auto-btn");

    defaultBtn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    autoBtn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));

    await new Promise((resolve) => setTimeout(resolve, 120));

    const defaultDots = Array.from(
      defaultBtn.querySelectorAll<SVGGElement>('g[data-l="d0"], g[data-l="d1"], g[data-l="d2"]'),
    );
    const autoDots = Array.from(
      autoBtn.querySelectorAll<SVGGElement>('g[data-l="d0"], g[data-l="d1"], g[data-l="d2"]'),
    );

    expect(defaultDots).toHaveLength(3);
    expect(defaultDots.every((dot) => dot.getAttribute("opacity") === null)).toBe(true);
    expect(autoDots).toHaveLength(3);
    expect(autoDots.some((dot) => dot.getAttribute("opacity") !== null)).toBe(true);

    autoBtn.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
  });
});
