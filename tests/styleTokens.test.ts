import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");

const DEPRECATED_HEX_COLORS = [
  "#eb9c9c",
  "#f0b2b2",
  "#e5a8a8",
  "#f2aaaa",
  "#f3aaaa",
  "#d9bd8f",
  "#e59494",
  "#d8b07a",
  "#b91c1c",
  "#991b1b",
];

const DEPRECATED_RGB_COLORS = [
  "rgba(229,148,148,",
  "rgba(216,176,122,",
  "rgba(147,196,174,",
  "rgba(217,108,108",
  "rgba(196,147,72",
  "rgba(202,158,92",
  "rgba(217,176,122",
  "rgba(240,178,178",
  "rgba(180,62,62",
  "rgba(43,16,16,",
  "rgba(36,16,18,",
  "rgba(255,190,190,",
];

const DEPRECATED_COLORS = [...DEPRECATED_HEX_COLORS, ...DEPRECATED_RGB_COLORS];

const WAVE_SELECTOR =
  /(?:audio-wave|waveform-placeholder|audio-version-wave|version-audio-preview)/;
const ALLOWED_RADIUS = /^var\(--radius-(?:xs|sm|md|lg|xl|2xl|pill)\)$/;

function normalized(text: string): string {
  return text.toLowerCase().replace(/\s+/g, "");
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

function pxValue(value: string, unit: string): number {
  const amount = Number(value);
  if (unit === "rem" || unit === "em") return amount * 16;
  return amount;
}

function radiusTokens(value: string): string[] {
  return value
    .replace(/!important/g, "")
    .split(/[\s/]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function selectorAllowsWave(selector: string): boolean {
  return WAVE_SELECTOR.test(selector);
}

export function findStylesheetViolations(source: string, file = "fixture.css"): string[] {
  const violations: string[] = [];
  const lines = stripComments(source).split("\n");
  const deprecatedColors = file.endsWith("tokens-base.css")
    ? DEPRECATED_RGB_COLORS
    : DEPRECATED_COLORS;
  const stack: string[] = [];
  let selectorBuffer = "";

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const trimmed = line.trim();
    if (!trimmed) return;

    const normalizedLine = normalized(line);
    for (const color of deprecatedColors) {
      if (normalizedLine.includes(color)) {
        violations.push(`${file}:${lineNumber}: deprecated semantic color ${color}`);
      }
    }

    const open = line.indexOf("{");
    const close = line.indexOf("}");
    if (open >= 0) {
      const selector = `${selectorBuffer} ${line.slice(0, open)}`.trim();
      stack.push(selector);
      selectorBuffer = "";
    } else if (close >= 0) {
      stack.pop();
      selectorBuffer = "";
    } else if (trimmed.endsWith(";")) {
      const selector = stack[stack.length - 1] ?? "";
      const fontMatch = /font-size:\s*([0-9.]+)(px|rem|em|%)/.exec(line);
      if (fontMatch) {
        const amount = pxValue(fontMatch[1]!, fontMatch[2]!);
        if (amount < 11) {
          violations.push(
            `${file}:${lineNumber}: font-size ${fontMatch[1]}${fontMatch[2]} is below 11px`,
          );
        }
      }

      const radiusMatch = /border-radius:\s*([^;]+);/.exec(line);
      if (radiusMatch) {
        for (const token of radiusTokens(radiusMatch[1]!)) {
          if (token === "0" || token === "0px" || token === "50%" || token === "inherit") {
            continue;
          }
          if (ALLOWED_RADIUS.test(token)) continue;
          if (token === "2px" && selectorAllowsWave(selector)) continue;
          violations.push(`${file}:${lineNumber}: unregistered border-radius ${token}`);
        }
      }
    } else {
      selectorBuffer = `${selectorBuffer} ${trimmed}`.trim();
    }
  });

  return violations;
}

export function findInlineStyleViolations(source: string, file = "fixture.tsx"): string[] {
  const violations: string[] = [];
  const lines = stripComments(source).split("\n");

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const normalizedLine = normalized(line);
    for (const color of DEPRECATED_COLORS) {
      if (normalizedLine.includes(color)) {
        violations.push(`${file}:${lineNumber}: deprecated semantic color ${color}`);
      }
    }

    const fontMatch = /fontSize\s*:\s*["']?([0-9.]+)(px|rem|em)?["']?/.exec(line);
    if (fontMatch) {
      const amount = fontMatch[2] ? pxValue(fontMatch[1]!, fontMatch[2]) : Number(fontMatch[1]);
      if (amount < 11) {
        violations.push(
          `${file}:${lineNumber}: fontSize ${fontMatch[1]}${fontMatch[2] ?? ""} is below 11px`,
        );
      }
    }

    const radiusMatch = /borderRadius\s*:\s*["']([^"']+)["']/.exec(line);
    if (radiusMatch) {
      for (const token of radiusTokens(radiusMatch[1]!)) {
        if (token === "0" || token === "0px" || token === "50%" || token === "inherit") {
          continue;
        }
        if (ALLOWED_RADIUS.test(token)) continue;
        if (token === "2px" && /wave/i.test(line)) continue;
        violations.push(`${file}:${lineNumber}: unregistered borderRadius ${token}`);
      }
    }
  });

  return violations;
}

function walk(
  directory: string,
  extensions: string[],
  skip = new Set([".git", "node_modules", "build", ".mygo"]),
): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skip.has(entry.name)) continue;
      files.push(...walk(join(directory, entry.name), extensions, skip));
      continue;
    }
    if (extensions.some((extension) => entry.name.endsWith(extension))) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

function relative(path: string): string {
  return path.slice(ROOT.length + 1);
}

function repositoryViolations(): string[] {
  const violations = [
    ...walk(SRC, [".css"]).flatMap((path) =>
      findStylesheetViolations(readFileSync(path, "utf8"), relative(path)),
    ),
    ...walk(SRC, [".ts", ".tsx"]).flatMap((path) =>
      findInlineStyleViolations(readFileSync(path, "utf8"), relative(path)),
    ),
  ];
  for (const path of walk(ROOT, [".go"])) {
    const source = normalized(readFileSync(path, "utf8"));
    for (const color of DEPRECATED_COLORS) {
      if (source.includes(color)) {
        violations.push(`${relative(path)}: deprecated semantic color ${color}`);
      }
    }
  }
  return violations;
}

describe("style token guard", () => {
  test("rejects deprecated colors, sub-11px type and unregistered radii", () => {
    const violations = findStylesheetViolations(
      `.bad {
        color: #EB9C9C;
        font-size: 9px;
        border-radius: 7px;
      }
      .bad-wave {
        border-radius: 2px;
      }`,
      "fixture.css",
    );
    expect(violations).toEqual([
      "fixture.css:2: deprecated semantic color #eb9c9c",
      "fixture.css:3: font-size 9px is below 11px",
      "fixture.css:4: unregistered border-radius 7px",
      "fixture.css:7: unregistered border-radius 2px",
    ]);
  });

  test("rejects baseline semantic colors expressed as RGB alpha literals", () => {
    const violations = findStylesheetViolations(
      `.bad {
        background: rgba(229, 148, 148, 0.08);
        border-color: rgba(216, 176, 122, 0.2);
        order-color: rgba(147, 196, 174, 0.3);
        outline-color: rgba(43, 16, 16, 0.92);
      }`,
      "fixture.css",
    );
    expect(violations).toEqual([
      "fixture.css:2: deprecated semantic color rgba(229,148,148,",
      "fixture.css:3: deprecated semantic color rgba(216,176,122,",
      "fixture.css:4: deprecated semantic color rgba(147,196,174,",
      "fixture.css:5: deprecated semantic color rgba(43,16,16,",
    ]);
  });

  test("rejects a deprecated color in a multiline shadow declaration", () => {
    const violations = findStylesheetViolations(`.bad {
      box-shadow:
        0 0 0 1px rgba(229, 148, 148, .08),
        0 1px 2px var(--danger-soft);
    }`);
    expect(violations).toEqual(["fixture.css:3: deprecated semantic color rgba(229,148,148,"]);
  });

  test("allows token definitions in tokens-base but not RGB alpha literals", () => {
    const allowed = findStylesheetViolations(
      `:root {
        --color-status-failed: #e59494;
        --danger-soft: color-mix(in srgb, var(--danger) 12%, transparent);
      }`,
      "tokens-base.css",
    );
    expect(allowed).toEqual([]);
    const rejected = findStylesheetViolations(
      `:root {
        --danger-soft: rgba(229, 148, 148, 0.12);
      }`,
      "tokens-base.css",
    );
    expect(rejected).toEqual(["tokens-base.css:2: deprecated semantic color rgba(229,148,148,"]);
  });

  test("rejects inline style values expressed in source", () => {
    const violations = findInlineStyleViolations(
      `const style = { fontSize: 10, borderRadius: "8px", color: "#f0b2b2" };`,
      "fixture.tsx",
    );
    expect(violations).toContain("fixture.tsx:1: fontSize 10 is below 11px");
    expect(violations).toContain("fixture.tsx:1: unregistered borderRadius 8px");
    expect(violations).toContain("fixture.tsx:1: deprecated semantic color #f0b2b2");
  });

  test("allows the waveform 2px radius and 50% circular controls", () => {
    const violations = findStylesheetViolations(
      `.audio-wave span {
        border-radius: 2px;
      }
      .version-audio-preview i {
        border-radius: 2px;
      }
      .play {
        border-radius: 50%;
      }
      .token {
        border-radius: var(--radius-xs);
        font-size: 0.6875rem;
      }`,
      "fixture.css",
    );
    expect(violations).toEqual([]);
  });

  test("repository scan covers the shared stylesheets and inline sources", () => {
    const stylesheets = walk(SRC, [".css"]).map(relative);
    const sources = walk(SRC, [".ts", ".tsx"]).map(relative);
    expect(stylesheets).toContain("src/styles/tokens-base.css");
    expect(stylesheets).toContain("src/styles/ui-primitives.css");
    expect(sources).toContain("src/App.tsx");
    expect(sources.length).toBeGreaterThan(10);
  });

  test("application source contains no style token regressions", () => {
    expect(repositoryViolations()).toEqual([]);
  });
});
