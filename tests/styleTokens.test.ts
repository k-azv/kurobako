import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { compile } from "tailwindcss";
import { cn } from "../src/lib/utils";

const require = createRequire(import.meta.url);
const { inspectArchSource } = require("../scripts/check-arch-gates.mjs") as {
  inspectArchSource: (source: string, rawFile: string) => string[];
};
const { inspectMarkdownDocs } = require("../scripts/check-doc-links.mjs") as {
  inspectMarkdownDocs: (files: string[]) => string[];
};
const {
  ALLOWED_STYLE_FILES,
  checkCssFileBudget,
  inspectStylesheet,
  inspectTailwindClassString,
  prepareCssForTestDom,
} = require("../scripts/check-style-gates.mjs") as {
  ALLOWED_STYLE_FILES: Set<string>;
  checkCssFileBudget: (files: string[]) => string[];
  inspectStylesheet: (source: string, rawFile: string) => string[];
  inspectTailwindClassString: (
    raw: string,
    loc: { location: string },
    seen: Set<string>,
    failures: string[],
  ) => void;
  prepareCssForTestDom: (source: string) => string;
};

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");
const DEPRECATED_HEX =
  "#eb9c9c #f0b2b2 #e5a8a8 #f2aaaa #f3aaaa #d9bd8f #e59494 #d8b07a #b91c1c #991b1b".split(" ");
const DEPRECATED_RGB = (
  "rgba(229,148,148, rgba(216,176,122, rgba(147,196,174, rgba(217,108,108 rgba(196,147,72 " +
  "rgba(202,158,92 rgba(217,176,122 rgba(240,178,178 rgba(180,62,62 rgba(43,16,16, rgba(36,16,18, rgba(255,190,190,"
).split(" ");
const DEPRECATED_COLORS = [...DEPRECATED_HEX, ...DEPRECATED_RGB];
const WAVE_SEL = /(?:audio-wave|waveform-placeholder|audio-version-wave|version-audio-preview)/;
const ALLOWED_RAD =
  /^var\(--(?:corner-(?:micro|xs|sm|md|lg|xl|2xl|pill)|radius-(?:xs|sm|md|lg|xl|2xl|pill))\)$/;
const RAW_RAD = new Set(["0", "0px", "50%", "inherit"]);

const norm = (text: string) => text.toLowerCase().replace(/\s+/g, "");
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
const pxVal = (val: string, unit?: string) =>
  unit === "rem" || unit === "em" ? Number(val) * 16 : Number(val);
const colorHits = (line: string, file: string, lineNo: number, colors: string[]) => {
  const normalized = norm(line);
  return colors
    .filter((col) => normalized.includes(col))
    .map((col) => `${file}:${lineNo}: deprecated semantic color ${col}`);
};

function scanLine(
  line: string,
  file: string,
  lineNo: number,
  colors: string[],
  wave: boolean,
  inline: boolean,
): string[] {
  const out = colorHits(line, file, lineNo, colors);
  const fRe = inline
    ? /fontSize\s*:\s*["']?([0-9.]+)(px|rem|em)?/
    : /font-size:\s*([0-9.]+)(px|rem|em|%)/;
  const font = fRe.exec(line);
  if (font && pxVal(font[1]!, font[2]) < 11)
    out.push(
      `${file}:${lineNo}: ${inline ? "fontSize" : "font-size"} ${font[1]}${font[2] ?? ""} is below 11px`,
    );
  const rRe = inline ? /borderRadius\s*:\s*["']([^"']+)["']/ : /border-radius:\s*([^;]+);/;
  const rad = rRe.exec(line);
  if (!rad) return out;
  for (const tok of rad[1]!.replace(/!important/g, "").split(/[\s/]+/)) {
    if (tok && !RAW_RAD.has(tok) && !ALLOWED_RAD.test(tok) && !(tok === "2px" && wave))
      out.push(
        `${file}:${lineNo}: unregistered ${inline ? "borderRadius" : "border-radius"} ${tok}`,
      );
  }
  return out;
}

export function findStylesheetViolations(source: string, file = "fixture.css"): string[] {
  const colors = file.endsWith("tokens.css") ? DEPRECATED_RGB : DEPRECATED_COLORS;
  const stack: string[] = [];
  let buf = "";
  return strip(source)
    .split("\n")
    .flatMap((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return [];
      const [open, close] = [line.indexOf("{"), line.indexOf("}")];
      const isDecl = open < 0 && close < 0 && trimmed.endsWith(";");
      const wave = WAVE_SEL.test(stack[stack.length - 1] ?? "");
      const res = isDecl
        ? scanLine(line, file, idx + 1, colors, wave, false)
        : colorHits(line, file, idx + 1, colors);
      if (open >= 0) {
        stack.push(`${buf} ${line.slice(0, open)}`.trim());
        buf = "";
      } else if (close >= 0) {
        stack.pop();
        buf = "";
      } else if (!isDecl) buf = `${buf} ${trimmed}`.trim();
      return res;
    });
}

export function findInlineStyleViolations(source: string, file = "fixture.tsx"): string[] {
  return strip(source)
    .split("\n")
    .flatMap((line, idx) =>
      scanLine(line, file, idx + 1, DEPRECATED_COLORS, /wave/i.test(line), true),
    );
}

const SKIP = new Set([".git", "node_modules", "build", ".mygo"]);
const walk = (dir: string, exts: string[]): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : walk(full, exts);
    return exts.some((ext) => entry.name.endsWith(ext)) ? [full] : [];
  });
const rel = (path: string) => path.slice(ROOT.length + 1).replace(/\\/g, "/");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("style token guard", () => {
  test("rejects deprecated hex/rgb, multiline shadows, sub-11px type, and unregistered radii", () => {
    const css = `.bad {\n  color: #EB9C9C;\n  font-size: 9px;\n  border-radius: 7px;\n  background: rgba(229, 148, 148, 0.08);\n  border-color: rgba(216, 176, 122, 0.2);\n  order-color: rgba(147, 196, 174, 0.3);\n  outline-color: rgba(43, 16, 16, 0.92);\n  box-shadow:\n    0 0 0 1px rgba(229, 148, 148, .08),\n    0 1px 2px var(--danger-soft);\n}\n.bad-wave {\n  border-radius: 2px;\n}`;
    const exp = (
      "2: deprecated semantic color #eb9c9c|3: font-size 9px is below 11px|4: unregistered border-radius 7px|" +
      "5: deprecated semantic color rgba(229,148,148,|6: deprecated semantic color rgba(216,176,122,|" +
      "7: deprecated semantic color rgba(147,196,174,|8: deprecated semantic color rgba(43,16,16,|" +
      "10: deprecated semantic color rgba(229,148,148,|14: unregistered border-radius 2px"
    ).split("|");
    expect(findStylesheetViolations(css)).toEqual(exp.map((msg) => `fixture.css:${msg}`));
  });

  test("allows tokens hex, waveform 2px, 50% circular controls, and flags inline violations", () => {
    const okBase =
      ":root {\n  --c: #e59494;\n  --d: color-mix(in srgb, var(--danger) 12%, transparent);\n}";
    const badBase = ":root {\n  --danger-soft: rgba(229, 148, 148, 0.12);\n}";
    const okCss =
      ".audio-wave span {\n  border-radius: 2px;\n}\n.version-audio-preview i {\n  border-radius: 2px;\n}\n.play {\n  border-radius: 50%;\n}\n.tok {\n  border-radius: var(--corner-xs);\n  font-size: 0.6875rem;\n}";
    expect(findStylesheetViolations(okBase, "tokens.css")).toEqual([]);
    expect(findStylesheetViolations(badBase, "tokens.css")).toEqual([
      "tokens.css:2: deprecated semantic color rgba(229,148,148,",
    ]);
    expect(findStylesheetViolations(okCss)).toEqual([]);
    const inline = 'const style = { fontSize: 10, borderRadius: "8px", color: "#f0b2b2" };';
    expect(findInlineStyleViolations(inline)).toEqual([
      "fixture.tsx:1: deprecated semantic color #f0b2b2",
      "fixture.tsx:1: fontSize 10 is below 11px",
      "fixture.tsx:1: unregistered borderRadius 8px",
    ]);
  });

  test("repository scan covers shared stylesheets/sources with zero style token regressions", () => {
    const sheets = walk(SRC, [".css"]).map(rel);
    const srcs = walk(SRC, [".ts", ".tsx"]).map(rel);
    expect(sheets).toContain("src/styles/tokens.css");
    expect(sheets).toContain("src/styles/ui-primitives.css");
    expect(sheets).toContain("src/styles/viewer.css");
    expect(sheets).toContain("src/styles/editors.css");
    expect(sheets).not.toContain("src/styles/tokens-base.css");
    expect(srcs).toContain("src/App.tsx");
    expect(srcs.length).toBeGreaterThan(10);
    const goHits = walk(ROOT, [".go"]).flatMap((file) =>
      colorHits(readFileSync(file, "utf8"), rel(file), 1, DEPRECATED_COLORS).map((msg) =>
        msg.replace(":1:", ":"),
      ),
    );
    expect([
      ...sheets.flatMap((file) => findStylesheetViolations(read(file), file)),
      ...srcs.flatMap((file) => findInlineStyleViolations(read(file), file)),
      ...goHits,
    ]).toEqual([]);
  });
});

describe("CSS AST gate (check-style-gates.mjs)", () => {
  test("blocks raw colors, radii, shadows, blurs, sub-11px font sizes, and feature Base UI selectors", () => {
    const badCss = `
.bad {
  color: #123456;
  background: rgba(255, 255, 255, 0.08);
  border-color: red;
  border-radius: 7px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(8px);
  font-size: 9px;
}
.bad-font-shorthand {
  font: 10px/1.4 sans-serif;
}
.bad-shadow {
  box-shadow: 0 4px 12px var(--surface-canvas);
}
.bad-layered-shadow {
  box-shadow: var(--elevation-thumb), 0 2px 8px;
}
.leak[data-popup-open] {
  transform-origin: var(--transform-origin);
}
.leak[ data-open ] {
  opacity: 1;
}
.leak[data-dragging] {
  opacity: 0.5;
}
.bad-apply {
  @apply rounded-[13px] bg-red-500 data-[popup-open]:opacity-100;
}
.bad-var-fallback {
  color: var(--missing, red);
  border-inline-color: blue;
}
`;
    const violations = inspectStylesheet(badCss, "src/styles/feature.css");
    expect(violations.some((msg) => msg.includes("[no-raw-color]") && msg.includes("#123456"))).toBe(
      true,
    );
    expect(violations.some((msg) => msg.includes("[no-raw-color]") && msg.includes("rgba("))).toBe(
      true,
    );
    expect(violations.some((msg) => msg.includes("[no-raw-color]") && msg.includes('"red"'))).toBe(
      true,
    );
    expect(violations.some((msg) => msg.includes("[no-raw-color]") && msg.includes('"blue"'))).toBe(
      true,
    );
    expect(violations.some((msg) => msg.includes("[no-raw-radius]") && msg.includes("7px"))).toBe(
      true,
    );
    expect(violations.some((msg) => msg.includes("[no-raw-shadow]"))).toBe(true);
    expect(
      violations.some((msg) => msg.includes("[no-raw-shadow]") && msg.includes("每一层")),
    ).toBe(true);
    expect(violations.some((msg) => msg.includes("[no-raw-blur]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[no-sub-11px-font]") && msg.includes("9px"))).toBe(
      true,
    );
    expect(
      violations.some((msg) => msg.includes("[no-sub-11px-font]") && msg.includes("10px")),
    ).toBe(true);
    expect(
      violations.some(
        (msg) =>
          msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("[data-popup-open]"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (msg) =>
          msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("--transform-origin"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (msg) => msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("[data-dragging]"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (msg) => msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("[ data-open ]"),
      ),
    ).toBe(true);
    expect(violations.some((msg) => msg.includes("rounded-[13px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-red-500"))).toBe(true);
    expect(
      violations.some(
        (msg) => msg.includes("[base-ui-only-in-ui]") && msg.includes("data-[popup-open]:opacity-100"),
      ),
    ).toBe(true);

    const fakeTokensViolations = inspectStylesheet(
      ":root { --x: #123456; }",
      "src/features/fake/tokens.css",
    );
    expect(fakeTokensViolations.some((msg) => msg.includes("[no-raw-color]"))).toBe(true);

    const tokensBaseUiLeak = `
:root { --surface-canvas: #08090c; --leak: var(--transform-origin); }
@theme inline {
  --color-*: initial;
  --radius-*: initial;
  --shadow-*: initial;
  --blur-*: initial;
}
.menu[data-popup-open] { opacity: 1; }
`;
    const tokensLeakViolations = inspectStylesheet(tokensBaseUiLeak, "src/styles/tokens.css");
    expect(
      tokensLeakViolations.some(
        (msg) =>
          msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("[data-popup-open]"),
      ),
    ).toBe(true);
    expect(
      tokensLeakViolations.some(
        (msg) =>
          msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("--transform-origin"),
      ),
    ).toBe(true);
  });

  test("enforces tokens.css @theme inline reset order/values and src/style.css entry import contract", () => {
    const missingResetTokens = `
@theme inline {
  --color-*: initial;
  --radius-sm: var(--corner-sm);
  --radius-*: initial;
  --radius-card: 13px;
  --color-bad: #ff0000;
  --shadow-bad: 0 2px 8px var(--rim-resting);
  --blur-bad: 12px;
}
`;
    const tokenViolations = inspectStylesheet(missingResetTokens, "src/styles/tokens.css");
    expect(
      tokenViolations.some(
        (msg) => msg.includes("[theme-namespace-reset]") && msg.includes("--radius-sm"),
      ),
    ).toBe(true);
    expect(
      tokenViolations.some(
        (msg) => msg.includes("[theme-namespace-reset]") && msg.includes("--shadow-*: initial"),
      ),
    ).toBe(true);
    expect(
      tokenViolations.some(
        (msg) => msg.includes("[theme-namespace-reset]") && msg.includes("--blur-*: initial"),
      ),
    ).toBe(true);
    expect(
      tokenViolations.some((msg) => msg.includes("[no-raw-radius]") && msg.includes("--radius-card")),
    ).toBe(true);
    expect(
      tokenViolations.some((msg) => msg.includes("[no-raw-color]") && msg.includes("--color-bad")),
    ).toBe(true);
    expect(
      tokenViolations.some((msg) => msg.includes("[no-raw-shadow]") && msg.includes("--shadow-bad")),
    ).toBe(true);
    expect(
      tokenViolations.some((msg) => msg.includes("[no-raw-blur]") && msg.includes("--blur-bad")),
    ).toBe(true);

    const badOrderEntry = `
@import "./styles/tokens.css";
@import "tailwindcss";
@import "./styles/canvas.css";
`;
    const entryViolations = inspectStylesheet(badOrderEntry, "src/style.css");
    expect(entryViolations.some((msg) => msg.includes("[style-entry-import-order]"))).toBe(true);
    expect(entryViolations.some((msg) => msg.includes("[style-entry-missing-import]"))).toBe(true);
  });

  test("allows compliant semantic tokens and restricts Base UI selectors to ui-primitives.css", () => {
    const okFeatureCss = `
.good {
  color: var(--ink-primary);
  background: color-mix(in srgb, var(--surface-panel) 80%, transparent);
  border-radius: var(--corner-sm);
  box-shadow: var(--elevation-hud-pill), inset 0 0 0 1px var(--rim-resting);
  backdrop-filter: blur(var(--blur-scrim));
  font-size: 11px;
}
.good-font-shorthand {
  font: 12px/10px sans-serif;
}
.good-keyword-font {
  font: inherit;
}
.good-apply {
  @apply bg-panel text-ink-primary rounded-sm;
}
.ok-attr[data-open-delay="200"] {
  opacity: 1;
}
.circle {
  border-radius: 50%;
  box-shadow: none;
}
`;
    expect(inspectStylesheet(okFeatureCss, "src/styles/feature.css")).toEqual([]);

    const okPrimitivesCss = `.ui-popover[data-starting-style] { transform-origin: var(--transform-origin); box-shadow: 0 0 0 4px var(--focus-media-backdrop); }
.media-scrubber-root[data-dragging] .media-scrubber-thumb { opacity: 1; }
.volume-popover, .effort-level-pill.is-active, .ink-color-swatch, .spin { opacity: 1; }`;
    expect(inspectStylesheet(okPrimitivesCss, "src/styles/ui-primitives.css")).toEqual([]);

    const prefixViolations = inspectStylesheet(
      `.viewer-filmstrip-item { opacity: 1; }\n.ui-popover:not(.canvas-node) { opacity: 1; }`,
      "src/styles/ui-primitives.css",
    );
    expect(prefixViolations.some((msg) => msg.includes("[ui-primitives-prefix-whitelist]") && msg.includes(".viewer-filmstrip-item"))).toBe(true);
    expect(prefixViolations.some((msg) => msg.includes("[ui-primitives-prefix-whitelist]") && msg.includes(".canvas-node"))).toBe(true);

    const scopedBaseUiViolations = inspectStylesheet(
      `.volume-popover[data-disabled] { opacity: 0.5; }
.ui-button, .effort-level-pill[data-disabled] { opacity: 0.5; }
.ui-popover, .ink-color-swatch { transform-origin: var(--transform-origin); }`,
      "src/styles/ui-primitives.css",
    );
    expect(scopedBaseUiViolations.some((msg) => msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes(".volume-popover[data-disabled]"))).toBe(true);
    expect(scopedBaseUiViolations.some((msg) => msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes(".effort-level-pill[data-disabled]"))).toBe(true);
    expect(scopedBaseUiViolations.some((msg) => msg.includes("[no-base-ui-data-in-feature-css]") && msg.includes("--transform-origin"))).toBe(true);

    expect(ALLOWED_STYLE_FILES.size).toBe(11);
    expect(ALLOWED_STYLE_FILES.has("src/styles/viewer.css")).toBe(true);
    expect(ALLOWED_STYLE_FILES.has("src/styles/editors.css")).toBe(true);
    expect(checkCssFileBudget(Array.from(ALLOWED_STYLE_FILES))).toEqual([]);
    expect(checkCssFileBudget(["src/style.css"])).toEqual([]);
    expect(checkCssFileBudget(["src/styles/extra.css"])).toHaveLength(1);
    expect(checkCssFileBudget(["src/features/canvas/leak.css"])).toHaveLength(1);
  });

  test("all repository stylesheets pass style gates and zero Base UI L2 leaks remain", () => {
    const sheets = walk(SRC, [".css"]).map(rel);
    expect(checkCssFileBudget(sheets)).toEqual([]);
    const violations = sheets.flatMap((file) => inspectStylesheet(read(file), file));
    expect(violations).toEqual([]);
  });
});

describe("TS/TSX AST gates (check-arch-gates.mjs)", () => {
  test("blocks @base-ui/react outside src/components/ui/ and allows inside ui/", () => {
    const badFeature = `import { Slider } from "@base-ui/react/slider"; export const x = Slider;`;
    const badShared = `export { Dialog } from "@base-ui/react/dialog";`;
    const okUi = `import { Slider } from "@base-ui/react/slider"; export function Demo(): null { return null; }`;

    expect(
      inspectArchSource(badFeature, "src/features/canvas/Bad.tsx").some((msg) =>
        msg.includes("[base-ui-only-in-ui]"),
      ),
    ).toBe(true);
    expect(
      inspectArchSource(badShared, "src/components/shared/Bad.ts").some((msg) =>
        msg.includes("[base-ui-only-in-ui]"),
      ),
    ).toBe(true);
    expect(inspectArchSource(okUi, "src/components/ui/demo.tsx")).toEqual([]);
  });

  test("blocks unconstrained Tailwind classes, arbitrary properties, Base UI variants, and inline styles in TSX", () => {
    const badTsx = `
import { cn } from "@/lib/utils";

const LOCAL_STYLE = { color: "red", boxShadow: "var(--elevation-thumb), 0 2px 8px" };
const LOCAL_CLASS_MAP = { danger: "bg-[linear-gradient(red,blue)]" };

export function Bad({ active, mode }: { active: boolean; mode: "danger" }): React.JSX.Element {
  const localClass = "rounded-tl-[11px] bg-[rebeccapurple]";
  return (
    <div
      className={cn(
        "bg-red-500 text-white bg-[#123456] bg-[red] bg-[radial-gradient(#fff,transparent)] border-t-[#abcdef] rounded-[13px] rounded-t-[13px] shadow-[0_2px_8px_black] drop-shadow-[0_2px_4px_black] backdrop-blur-md text-[9px]",
        "[border-radius:13px] [color:red] [background:#fff] [box-shadow:0_2px_8px_black] [font-size:10px] [backdrop-filter:blur(10px)]",
        "data-[popup-open]:opacity-100 data-[starting-style]:scale-95 data-[highlighted]:bg-well [&[data-open]]:block",
        localClass,
        LOCAL_CLASS_MAP[mode],
      )}
      style={{
        ...LOCAL_STYLE,
        borderStartStartRadius: 13,
        borderEndEndRadius: "8px",
        color: active ? "var(--missing, red)" : "#000000",
        borderRadius: "8px",
        fontSize: 10,
      }}
    >
      <DialogContent
        backdropClassName="rounded-[15px]"
        viewportClassName="bg-sky-500"
        inputClassName="text-[8px]"
        triggerClassName="shadow-[0_1px_2px_black]"
      />
      <div style={active ? { color: "red", borderStartEndRadius: "9px", borderEndStartRadius: "10px" } : undefined} />
    </div>
  );
}
`;
    const violations = inspectArchSource(badTsx, "src/features/canvas/Bad.tsx");
    expect(violations.some((msg) => msg.includes("bg-red-500"))).toBe(true);
    expect(violations.some((msg) => msg.includes("text-white"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-[#123456]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-[red]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-[linear-gradient(red,blue)]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-[radial-gradient(#fff,transparent)]"))).toBe(
      true,
    );
    expect(violations.some((msg) => msg.includes("border-t-[#abcdef]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("rounded-[13px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("rounded-t-[13px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("rounded-tl-[11px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-[rebeccapurple]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("shadow-[0_2px_8px_black]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("drop-shadow-[0_2px_4px_black]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("backdrop-blur-md"))).toBe(true);
    expect(violations.some((msg) => msg.includes("text-[9px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[border-radius:13px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[color:red]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[background:#fff]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[box-shadow:0_2px_8px_black]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[font-size:10px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[backdrop-filter:blur(10px)]"))).toBe(true);
    expect(
      violations.some(
        (msg) => msg.includes("[base-ui-only-in-ui]") && msg.includes("data-[popup-open]:opacity-100"),
      ),
    ).toBe(true);
    expect(violations.some((msg) => msg.includes("data-[starting-style]:scale-95"))).toBe(true);
    expect(violations.some((msg) => msg.includes("data-[highlighted]:bg-well"))).toBe(true);
    expect(violations.some((msg) => msg.includes("[&[data-open]]:block"))).toBe(true);
    expect(violations.some((msg) => msg.includes("rounded-[15px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("bg-sky-500"))).toBe(true);
    expect(violations.some((msg) => msg.includes("text-[8px]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("shadow-[0_1px_2px_black]"))).toBe(true);
    expect(violations.some((msg) => msg.includes("var(--missing, red)"))).toBe(true);
    expect(violations.some((msg) => msg.includes("boxShadow"))).toBe(true);
    expect(violations.some((msg) => msg.includes("borderStartStartRadius"))).toBe(true);
    expect(violations.some((msg) => msg.includes("borderStartEndRadius"))).toBe(true);
    expect(violations.some((msg) => msg.includes("borderEndStartRadius"))).toBe(true);
    expect(violations.some((msg) => msg.includes("borderEndEndRadius"))).toBe(true);
    expect(violations.some((msg) => msg.includes("borderRadius"))).toBe(true);
    expect(violations.some((msg) => msg.includes("fontSize"))).toBe(true);

    const badTsHelper = `import { cn } from "@/lib/utils"; export const BAD_CLASS = cn("rounded-tl-[11px] bg-[rebeccapurple]");`;
    expect(
      inspectArchSource(badTsHelper, "src/features/canvas/badHelper.ts").some((msg) =>
        msg.includes("rounded-tl-[11px]"),
      ),
    ).toBe(true);

    const okTsx = `
const OK_HINT = "请移除 bg-red-500 与 rounded-[13px]";
const OK_OBJ = { title: "禁止 bg-[red] 裸色" };

export function Good(): React.JSX.Element {
  return (
    <div
      className="bg-panel text-ink-primary rounded-sm shadow-hud-pill w-[224px] text-[11px] bg-[linear-gradient(to_right,var(--surface-panel),var(--surface-elevated))] [scrollbar-color:var(--border-strong)_transparent] data-[open-delay]:opacity-100 [&[data-open-delay]]:opacity-100"
      style={{
        width: "50%",
        aspectRatio: "16/9",
        borderStartStartRadius: "var(--corner-sm)",
        boxShadow: "0 0 0 4px var(--focus-media-backdrop)",
      }}
    >
      {OK_HINT}
      {OK_OBJ.title}
    </div>
  );
}
`;
    expect(inspectArchSource(okTsx, "src/features/canvas/Good.tsx")).toEqual([]);

    const okUiPrimitive = `
export function UiPrimitive(): React.JSX.Element {
  return <div className="data-[popup-open]:opacity-100 [&[data-open]]:block" />;
}
`;
    expect(inspectArchSource(okUiPrimitive, "src/components/ui/primitive.tsx")).toEqual([]);
  });

  test("[src-root-budget] restricts src/ root files to main.tsx, App.tsx, mygo.ts, and locales.ts", () => {
    for (const file of ["src/main.tsx", "src/App.tsx", "src/mygo.ts", "src/locales.ts"]) {
      expect(inspectArchSource("export const ok = true;", file)).toEqual([]);
    }
    expect(inspectArchSource("export const ok = true;", "src/features/canvas/helper.ts")).toEqual(
      [],
    );

    const violations = inspectArchSource("export const ok = true;", "src/helper.ts");
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("[src-root-budget]");
    expect(violations[0]).toContain("src/main.tsx、src/App.tsx、src/mygo.ts、src/locales.ts");
    expect(violations[0]).toContain("src/features/");
    expect(violations[0]).toContain("src/components/");
    expect(violations[0]).toContain("src/api/");
    expect(violations[0]).toContain("src/lib/");
  });

  test("[no-cross-feature-import] allows App to mount settings and blocks cross-feature imports into or out of settings", () => {
    const appComposition = `import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";\nexport const Root = SettingsModalProvider;`;
    expect(inspectArchSource(appComposition, "src/App.tsx")).toEqual([]);

    const sharedContextUse = `import { useSettingsModalActions } from "@/components/shared/settingsModalContext";\nexport const useHook = useSettingsModalActions;`;
    expect(inspectArchSource(sharedContextUse, "src/features/projects/projectHomeToolbar.tsx")).toEqual(
      [],
    );

    const featureIntoFeature = `import { SettingsModal } from "@/features/settings/SettingsModal";\nexport const Panel = SettingsModal;`;
    expect(
      inspectArchSource(featureIntoFeature, "src/features/projects/ProjectHome.tsx").some((msg) =>
        msg.includes("[no-cross-feature-import]"),
      ),
    ).toBe(true);

    const settingsIntoOtherFeature = `import { Canvas } from "@/features/canvas/Canvas";\nexport const CanvasRef = Canvas;`;
    expect(
      inspectArchSource(settingsIntoOtherFeature, "src/features/settings/SettingsModal.tsx").some(
        (msg) => msg.includes("[no-cross-feature-import]"),
      ),
    ).toBe(true);
  });

  test("[mygo-only-in-api] allows locale symbols only in src/lib/i18n.ts and keeps locales values behind it", () => {
    const i18nOk = `
import { direction, isMyGo, locale, onLocaleChange } from "mygo-runtime";
import { messagesIn, type Messages } from "@/locales";
export type { Messages } from "@/locales";
export const probe = (): unknown => [isMyGo(), locale(), direction(), onLocaleChange, messagesIn];
`;
    expect(inspectArchSource(i18nOk, "src/lib/i18n.ts")).toEqual([]);

    const i18nBadSymbol = `import { runtime } from "mygo-runtime"; export const r = runtime;`;
    expect(
      inspectArchSource(i18nBadSymbol, "src/lib/i18n.ts").some(
        (msg) => msg.includes("[mygo-only-in-api]") && msg.includes("runtime"),
      ),
    ).toBe(true);

    const otherRuntime = `import { locale } from "mygo-runtime"; export const tag = locale;`;
    expect(
      inspectArchSource(otherRuntime, "src/features/canvas/Bad.ts").some(
        (msg) => msg.includes("[mygo-only-in-api]") && msg.includes("locale"),
      ),
    ).toBe(true);

    const runtimeLocales = `import { messagesIn } from "@/locales"; export const m = messagesIn;`;
    expect(
      inspectArchSource(runtimeLocales, "src/features/canvas/Bad.ts").some((msg) =>
        msg.includes("[locales-boundary]"),
      ),
    ).toBe(true);

    const typeOnlyLocales = `import type { Messages } from "@/locales"; export type M = Messages;`;
    expect(inspectArchSource(typeOnlyLocales, "src/features/canvas/Bad.ts")).toEqual([]);

    const reexportLocales = `export { messagesIn } from "@/locales";`;
    expect(
      inspectArchSource(reexportLocales, "src/lib/other.ts").some((msg) =>
        msg.includes("[locales-boundary]"),
      ),
    ).toBe(true);

    const typeReexportLocales = `export type { Messages } from "@/locales";`;
    expect(inspectArchSource(typeReexportLocales, "src/lib/other.ts")).toEqual([]);
  });

  test("[text-stream-restricted] blocks raw textStream access outside src/api/ with the same gate as resourceChanged", () => {
    const memberAccess = `const stream = events.textStream;`;
    const callAccess = `mygo.on("textStream", () => {});`;
    const computedAccess = `const stream = events["textStream"];`;
    expect(
      inspectArchSource(memberAccess, "src/features/canvas/Bad.ts").some((msg) =>
        msg.includes("[text-stream-restricted]"),
      ),
    ).toBe(true);
    expect(
      inspectArchSource(callAccess, "src/lib/bad.ts").some((msg) =>
        msg.includes("[text-stream-restricted]"),
      ),
    ).toBe(true);
    expect(
      inspectArchSource(computedAccess, "src/components/shared/Bad.ts").some((msg) =>
        msg.includes("[text-stream-restricted]"),
      ),
    ).toBe(true);
    expect(
      inspectArchSource(
        `const stream = events.textStream; export const s = stream;`,
        "src/api/textStream.ts",
      ),
    ).toEqual([]);
    expect(
      inspectArchSource(
        `const resources = events.resourceChanged;`,
        "src/features/canvas/Bad.ts",
      ).some((msg) => msg.includes("[resource-changed-restricted]")),
    ).toBe(true);
    expect(
      inspectArchSource(
        `const jobs = events.taskProgress;`,
        "src/features/canvas/Bad.ts",
      ).some((msg) => msg.includes("[task-progress-restricted]")),
    ).toBe(true);
    expect(
      inspectArchSource(
        `mygo.on("taskProgress", () => {});`,
        "src/lib/bad.ts",
      ).some((msg) => msg.includes("[task-progress-restricted]")),
    ).toBe(true);
    expect(
      inspectArchSource(
        `const jobs = events["taskProgress"];`,
        "src/components/shared/Bad.ts",
      ).some((msg) => msg.includes("[task-progress-restricted]")),
    ).toBe(true);
    expect(
      inspectArchSource(
        `const jobs = events.taskProgress; export const j = jobs;`,
        "src/api/events.ts",
      ),
    ).toEqual([]);
  });

  test("[no-ui-emoji] blocks emoji in JSX text, string literals, and template literals", () => {
    const flagsEmoji = (source: string, file: string) =>
      inspectArchSource(source, file).some(
        (msg) => msg.includes("[no-ui-emoji]") && msg.includes("src/components/ui/icons.tsx"),
      );

    expect(
      flagsEmoji(
        `export function Bad(): React.JSX.Element { return <div>😀</div>; }`,
        "src/features/canvas/Bad.tsx",
      ),
    ).toBe(true);
    expect(flagsEmoji(`const label = "保存 ✅";`, "src/features/canvas/bad.ts")).toBe(true);
    expect(flagsEmoji("const label = `保存 ${name} ✅`;", "src/features/canvas/bad.ts")).toBe(true);
    expect(flagsEmoji(`const flag = "🇯🇵";`, "src/features/canvas/bad.ts")).toBe(true);
    expect(flagsEmoji(`const keycap = "1️⃣";`, "src/features/canvas/bad.ts")).toBe(true);

    const okSource = `// 😀 注释不参与 UI 文本
const PLAIN = "普通中文 ASCII → ± × ≥";
export function Good(): React.JSX.Element {
  return <div title="提示">文本</div>;
}
`;
    expect(inspectArchSource(okSource, "src/features/canvas/Good.tsx")).toEqual([]);
    expect(flagsEmoji(`const label = "😀";`, "src/mygo.ts")).toBe(false);
  });

  test("[check-doc-links] rejects broken anchors and trailing fullwidth periods in markdown", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "kurobako-doc-gate-"));
    try {
      const okPath = join(tmpDir, "ok.md");
      const badPath = join(tmpDir, "bad.md");
      writeFileSync(
        okPath,
        "# Title\n\n## 目标章节\n\n指向 [本节](#目标章节)\n\n```md\n代码块内允许。\n```\n",
        "utf8",
      );
      writeFileSync(
        badPath,
        "# Bad\n\n段尾句号违规。\n\n断锚点 [坏链](ok.md#不存在章节)\n",
        "utf8",
      );
      expect(inspectMarkdownDocs([okPath])).toEqual([]);
      const badIssues = inspectMarkdownDocs([badPath]);
      expect(badIssues.some((msg) => msg.includes("[no-trailing-period]"))).toBe(true);
      expect(badIssues.some((msg) => msg.includes("[broken-anchor]"))).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("darkroom ink contrast guard", () => {
  type Rgba = readonly [number, number, number, number];
  type Rgb = readonly [number, number, number];

  const readRootColorTokens = (): Map<string, string> => {
    const source = read("src/styles/tokens.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const declarations = new Map<string, string>();
    for (const line of source.split("\n")) {
      const match = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/.exec(line);
      if (match) declarations.set(match[1]!, match[2]!.trim());
    }
    return declarations;
  };

  const parseColor = (raw: string, name: string): Rgba => {
    const hex = /^#([0-9a-f]{6})$/i.exec(raw);
    if (hex) {
      const value = hex[1]!;
      return [
        Number.parseInt(value.slice(0, 2), 16),
        Number.parseInt(value.slice(2, 4), 16),
        Number.parseInt(value.slice(4, 6), 16),
        1,
      ];
    }
    const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
      raw,
    );
    if (rgba) {
      return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])];
    }
    throw new Error(`unsupported color token ${name}: ${raw}`);
  };

  const resolveColor = (declarations: Map<string, string>, name: string): Rgba => {
    let raw = declarations.get(name);
    if (!raw) throw new Error(`missing color token ${name}`);
    for (let depth = 0; depth < 4; depth += 1) {
      const reference = /^var\(\s*(--[a-z0-9-]+)\s*\)$/.exec(raw);
      if (!reference) break;
      raw = declarations.get(reference[1]!);
      if (!raw) throw new Error(`missing referenced token ${reference[1]} for ${name}`);
    }
    return parseColor(raw, name);
  };

  const compositeOver = (foreground: Rgba, background: Rgb): Rgb => [
    foreground[0] * foreground[3] + background[0] * (1 - foreground[3]),
    foreground[1] * foreground[3] + background[1] * (1 - foreground[3]),
    foreground[2] * foreground[3] + background[2] * (1 - foreground[3]),
  ];

  const relativeLuminance = (rgb: Rgb): number => {
    const [red, green, blue] = rgb.map((channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
  };

  const contrastRatio = (first: Rgb, second: Rgb): number => {
    const lighter = Math.max(relativeLuminance(first), relativeLuminance(second));
    const darker = Math.min(relativeLuminance(first), relativeLuminance(second));
    return (lighter + 0.05) / (darker + 0.05);
  };

  test("secondary and muted ink reach WCAG 4.5:1 on every key darkroom surface", () => {
    const declarations = readRootColorTokens();
    const toRgb = (color: Rgba): Rgb => [color[0], color[1], color[2]];
    const panel: Rgb = toRgb(resolveColor(declarations, "--surface-panel"));
    const inkSecondary: Rgb = toRgb(resolveColor(declarations, "--ink-secondary"));
    const inkMuted: Rgb = toRgb(resolveColor(declarations, "--ink-muted"));
    expect(resolveColor(declarations, "--effort-pill-ink")).toEqual(
      resolveColor(declarations, "--ink-muted"),
    );
    const backgrounds: Record<string, Rgb> = {
      "--surface-canvas": toRgb(resolveColor(declarations, "--surface-canvas")),
      "--surface-base": toRgb(resolveColor(declarations, "--surface-base")),
      "--surface-panel": panel,
      "--surface-well": toRgb(resolveColor(declarations, "--surface-well")),
      // 交互透明层叠在常规面板表面，按最不利的混合结果校验
      "--interactive-rest": compositeOver(resolveColor(declarations, "--interactive-rest"), panel),
      "--interactive-active": compositeOver(
        resolveColor(declarations, "--interactive-active"),
        panel,
      ),
    };
    for (const [backgroundName, background] of Object.entries(backgrounds)) {
      for (const [inkName, ink] of [
        ["--ink-secondary", inkSecondary],
        ["--ink-muted", inkMuted],
      ] as const) {
        const ratio = contrastRatio(ink, background);
        if (ratio < 4.5) {
          throw new Error(`${inkName} on ${backgroundName} contrast ${ratio.toFixed(2)} < 4.5`);
        }
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      }
    }

    // 搜索未命中整层降暗在画布底色上合成后仍须保持 >= 4.5:1
    const canvas = backgrounds["--surface-canvas"]!;
    const canvasSource = read("src/styles/canvas.css");
    const readDimOpacity = (pattern: RegExp, label: string): number => {
      const match = pattern.exec(canvasSource);
      if (!match?.[1]) throw new Error(`missing dimmed opacity for ${label}`);
      return Number(match[1]);
    };
    const cardDim = readDimOpacity(
      /\.canvas-node:not\(\[data-search-match\]\)\s+\.node-main-card\s*\{\s*opacity:\s*([\d.]+)/,
      "unmatched node card",
    );
    const nameDim = readDimOpacity(
      /\.node-name-trigger\s*\{\s*opacity:\s*([\d.]+)/,
      "unmatched node name",
    );
    const cardDimBg = compositeOver([panel[0], panel[1], panel[2], cardDim], canvas);
    const cardDimMutedInk = compositeOver([inkMuted[0], inkMuted[1], inkMuted[2], cardDim], canvas);
    expect(contrastRatio(cardDimMutedInk, cardDimBg)).toBeGreaterThanOrEqual(4.5);
    const nameDimInk = compositeOver(
      [inkSecondary[0], inkSecondary[1], inkSecondary[2], nameDim],
      canvas,
    );
    expect(contrastRatio(nameDimInk, canvas)).toBeGreaterThanOrEqual(4.5);

    // 选中态高亮表面（--interactive-strong 与选中悬停 22% 混白）上的次级文字须达到 >= 4.5:1
    const inkPrimary = toRgb(resolveColor(declarations, "--ink-primary"));
    const selectedBg = compositeOver(resolveColor(declarations, "--interactive-strong"), panel);
    const selectedHoverBg = compositeOver(
      [inkPrimary[0], inkPrimary[1], inkPrimary[2], 0.22],
      panel,
    );
    expect(contrastRatio(inkSecondary, selectedBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(inkSecondary, selectedHoverBg)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("tokens.css + @theme inline runtime switching & cn() merge", () => {
  test("Tailwind v4 enforces closed token set and supports [data-theme] runtime override without self-reference", async () => {
    const tokensSource = read("src/styles/tokens.css");
    const compiler = await compile(`@import "tailwindcss";\n${tokensSource}`, {
      base: ROOT,
      loadStylesheet: async (id, base) => {
        const target = id === "tailwindcss" ? join(ROOT, "node_modules/tailwindcss/index.css") : id;
        return {
          path: target,
          base,
          content: readFileSync(target, "utf8"),
        };
      },
    });

    const compiled = compiler.build([
      "bg-canvas",
      "bg-canvas/80",
      "text-ink-primary",
      "rounded-sm",
      "shadow-hud-pill",
      "bg-red-500",
      "bg-white",
      "bg-black",
      "rounded-lg",
      "shadow-md",
      "backdrop-blur-md",
    ]);

    expect(compiled).toContain("var(--surface-canvas)");
    expect(compiled).toContain("color-mix(in oklab, var(--surface-canvas) 80%, transparent)");
    expect(compiled).toContain("var(--ink-primary)");
    expect(compiled).toContain("var(--corner-sm)");
    expect(compiled).toContain("var(--elevation-hud-pill)");

    expect(compiled).not.toContain(".bg-red-500");
    expect(compiled).not.toContain(".bg-white");
    expect(compiled).not.toContain(".bg-black");
    expect(compiled).not.toContain(".shadow-md");
    expect(compiled).not.toContain(".backdrop-blur-md");

    // Happy-DOM does not evaluate CSS @layer/@property/@supports blocks; flatten after verifying Tailwind output
    const styleEl = document.createElement("style");
    styleEl.textContent = `
${prepareCssForTestDom(compiled)}
[data-theme="test-override"] {
  --surface-canvas: #1a2030;
  --ink-primary: #d0e0f0;
  --corner-sm: 18px;
}
`;
    document.head.appendChild(styleEl);

    const host = document.createElement("div");
    const probe = document.createElement("div");
    probe.className = "bg-canvas text-ink-primary rounded-sm";
    host.appendChild(probe);
    document.body.appendChild(host);

    expect(getComputedStyle(probe).backgroundColor).toBe("#08090c");
    expect(getComputedStyle(probe).color).toBe("#f4f6fa");
    expect(getComputedStyle(probe).borderRadius).toBe("8px");

    host.setAttribute("data-theme", "test-override");
    expect(getComputedStyle(probe).backgroundColor).toBe("#1a2030");
    expect(getComputedStyle(probe).color).toBe("#d0e0f0");
    expect(getComputedStyle(probe).borderRadius).toBe("18px");

    styleEl.remove();
  });

  test("cn() merges custom rounded and shadow token groups without conflict leaks", () => {
    expect(cn("rounded-sm", "rounded-pill")).toBe("rounded-pill");
    expect(cn("shadow-hud-pill", "shadow-none")).toBe("shadow-none");
    expect(cn("shadow-rim-subtle", "shadow-aperture-focused")).toBe("shadow-aperture-focused");
    expect(cn("shadow-aperture-hover", "shadow-aperture-resting")).toBe("shadow-aperture-resting");
    expect(cn("bg-panel", "bg-elevated")).toBe("bg-elevated");
    expect(cn("ease-optical", "ease-linear")).toBe("ease-linear");
  });

  test("inspectTailwindClassString blocks surface color tokens used as text-* classes", () => {
    const badFailures: string[] = [];
    inspectTailwindClassString(
      "text-base text-base! hover:text-panel text-canvas text-well/80",
      { location: "test.tsx:1" },
      new Set<string>(),
      badFailures,
    );
    expect(badFailures).toHaveLength(5);
    expect(badFailures[0]).toContain("text-base");

    const okFailures: string[] = [];
    inspectTailwindClassString(
      "text-[16px] text-ink-primary text-ink-inverse bg-base bg-panel",
      { location: "test.tsx:2" },
      new Set<string>(),
      okFailures,
    );
    expect(okFailures).toHaveLength(0);
  });

  test("inspectArchSource blocks invalid data-media-focus values and ui primitive internal classes in features", () => {
    const bad = inspectArchSource(
      `export function Demo() {
        return <button data-media-focus="inner" className="ui-combobox-trigger">x</button>;
      }`,
      "src/features/video-editor/Demo.tsx",
    );
    expect(bad.some((msg) => msg.includes("[invalid-media-focus]"))).toBe(true);
    expect(bad.some((msg) => msg.includes("[no-ui-primitive-internal-class]"))).toBe(true);

    const ok = inspectArchSource(
      `export function Demo() {
        return <button data-media-focus="inset" className="ui-surface-hud">x</button>;
      }`,
      "src/features/video-editor/Demo.tsx",
    );
    expect(ok).toHaveLength(0);
  });

  test("inspectTailwindClassString blocks arbitrary pixel spacing and control heights while allowing container bounds and expressions", () => {
    const badFailures: string[] = [];
    inspectTailwindClassString(
      "h-[25px] h-[length:33px] gap-[5px] px-[7px] ps-[5px] pe-[5px] ms-[5px] me-[5px] pbs-[5px] pbe-[5px] mbs-[5px] mbe-[5px] hover:p-[7px] max-[760px]:px-[7px]! -mt-[3px] mt-[-7px] p-[7px_9px] p-[0_9px] [padding:7px] [padding:0_9px] [height:25px] [gap:5px] [margin:12px_auto] [padding:4px_5%] [gap:10px_normal] [margin:12px_calc(100%-4px)]",
      { location: "test.tsx:1" },
      new Set<string>(),
      badFailures,
    );
    expect(badFailures).toHaveLength(26);
    for (const msg of badFailures) {
      expect(msg).toContain("[no-arbitrary-spacing-or-control-height]");
    }

    const okFailures: string[] = [];
    inspectTailwindClassString(
      "h-8 gap-1.5 min-h-[240px] max-h-[400px] w-[320px] min-w-[120px] max-w-[640px] h-[min(68vh,600px)] h-[calc(100vh-24px)] p-[0] [padding:0] [padding:0px_auto] [margin:0_auto] [padding:100%] [height:calc(100%-12px)] [height:min(68vh,600px)] [height:clamp(12px,2vw,24px)] [padding:var(--space-sm)]",
      { location: "test.tsx:2" },
      new Set<string>(),
      okFailures,
    );
    expect(okFailures).toHaveLength(0);
  });

  test("inspectStylesheet blocks :hover rules that override .is-active background or color", () => {
    const bad = inspectStylesheet(
      `.ui-demo-btn:hover:not(:disabled) { background: var(--interactive-strong); }
       .ui-demo-btn.is-active { background: var(--accent-primary); color: var(--ink-inverse); }`,
      "src/styles/ui-primitives.css",
    );
    expect(bad.some((msg) => msg.includes("[hover-overrides-active]"))).toBe(true);

    const ok = inspectStylesheet(
      `.ui-demo-btn:hover:not(:disabled):not(.is-active) { background: var(--interactive-strong); }
       .ui-demo-btn.is-active { background: var(--accent-primary); color: var(--ink-inverse); }`,
      "src/styles/ui-primitives.css",
    );
    expect(ok).toHaveLength(0);
  });
});
