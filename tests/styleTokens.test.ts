import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
const ALLOWED_RAD = /^var\(--radius-(?:xs|sm|md|lg|xl|2xl|pill)\)$/;
const RAW_RAD = new Set(["0", "0px", "50%", "inherit"]);

const norm = (text: string) => text.toLowerCase().replace(/\s+/g, "");
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
const pxVal = (val: string, unit?: string) =>
  unit === "rem" || unit === "em" ? Number(val) * 16 : Number(val);
const colorHits = (line: string, file: string, lineNo: number, colors: string[]) =>
  colors
    .filter((col) => norm(line).includes(col))
    .map((col) => `${file}:${lineNo}: deprecated semantic color ${col}`);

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
  const colors = file.endsWith("tokens-base.css") ? DEPRECATED_RGB : DEPRECATED_COLORS;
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
const rel = (path: string) => path.slice(ROOT.length + 1);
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

  test("allows tokens-base hex, waveform 2px, 50% circular controls, and flags inline violations", () => {
    const okBase =
      ":root {\n  --c: #e59494;\n  --d: color-mix(in srgb, var(--danger) 12%, transparent);\n}";
    const badBase = ":root {\n  --danger-soft: rgba(229, 148, 148, 0.12);\n}";
    const okCss =
      ".audio-wave span {\n  border-radius: 2px;\n}\n.version-audio-preview i {\n  border-radius: 2px;\n}\n.play {\n  border-radius: 50%;\n}\n.tok {\n  border-radius: var(--radius-xs);\n  font-size: 0.6875rem;\n}";
    expect(findStylesheetViolations(okBase, "tokens-base.css")).toEqual([]);
    expect(findStylesheetViolations(badBase, "tokens-base.css")).toEqual([
      "tokens-base.css:2: deprecated semantic color rgba(229,148,148,",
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
    expect(sheets).toContain("src/styles/tokens-base.css");
    expect(sheets).toContain("src/styles/ui-primitives.css");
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
