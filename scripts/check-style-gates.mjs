/**
 * 设计系统 CSS AST 门禁（基于 postcss 解析，零白名单）
 *
 * 强制守卫样式约束：
 * 1. no-raw-color：禁止裸 #hex / rgb / hsl / oklch / oklab 与命名色（tokens.css :root 定义除外）
 * 2. no-raw-radius：border-radius 仅允许 0 / 0px / 50% / inherit / var(--corner-*)
 * 3. no-raw-shadow：box-shadow / text-shadow 按顶层逗号逐层校验，仅允许 none / inherit / var(--elevation-*) / var(--rim-*) / var(--focus-*) / var(--status-*)
 * 4. no-raw-blur：backdrop-filter / -webkit-backdrop-filter 仅允许 none / blur(var(--blur-*))
 * 5. no-sub-11px-font：font-size 与 font 简写字号不得小于 11px
 * 6. no-base-ui-data-in-feature-css：仅 ui-primitives.css 允许引用 Base UI 私有属性与变量
 * 7. css-file-budget & style-entry：src/style.css 严格校验导入顺序与完整性；src/styles/ 仅允许定稿的 9 个 CSS 文件
 * 8. @theme inline 约束与 @apply 视觉工具类校验
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireFromVite = createRequire(import.meta.resolve("vite"));
const postcss = requireFromVite("postcss");

export const ALLOWED_STYLE_FILES = new Set([
  "src/styles/tokens.css",
  "src/styles/ui-primitives.css",
  "src/styles/canvas.css",
  "src/styles/nodes.css",
  "src/styles/text-editor.css",
  "src/styles/configuration.css",
  "src/styles/library.css",
  "src/styles/workspace-hud.css",
  "src/styles/responsive.css",
]);

const BASE_UI_DATA_ATTR_NAMES =
  "popup-open|starting-style|ending-style|highlighted|selected|checked|dragging|active|disabled|panel-open|open|closed|side|align|nested";
const BASE_UI_DATA_SELECTOR_PATTERN = new RegExp(
  `\\[\\s*data-(?:${BASE_UI_DATA_ATTR_NAMES})(?=\\s*(?:\\]|[~|^$*]?=))`,
);
const BASE_UI_DATA_VARIANT_PATTERN = new RegExp(
  `(?:^|[-:])(?:not-)?data-\\[\\s*(?:${BASE_UI_DATA_ATTR_NAMES})(?=\\s*(?:\\]|[~|^$*]?=))`,
);
const BASE_UI_ARBITRARY_DATA_TOKEN_PATTERN = new RegExp(
  `\\[(?:\\s|_)*data-(?:${BASE_UI_DATA_ATTR_NAMES})(?=(?:\\s|_)*(?:\\]|[~|^$*]?=))`,
);
const BASE_UI_CSS_VARS = ["--transform-origin", "--anchor-width", "--available-height"];

export const RAW_COLOR_FUNCTION_OR_HEX_PATTERN =
  /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|color|hwb|lab|lch)\s*\(/i;
const SKIP_RAW_COLOR_PROPS = new Set(["content", "font-family", "src"]);
const NAMED_COLOR_PROPS = new Set([
  "color",
  "background",
  "background-color",
  "background-image",
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-block",
  "border-block-color",
  "border-block-start",
  "border-block-start-color",
  "border-block-end",
  "border-block-end-color",
  "border-inline",
  "border-inline-color",
  "border-inline-start",
  "border-inline-start-color",
  "border-inline-end",
  "border-inline-end-color",
  "outline",
  "outline-color",
  "fill",
  "stroke",
  "caret-color",
  "accent-color",
  "text-decoration-color",
  "column-rule",
  "column-rule-color",
  "filter",
  "scrollbar-color",
  "box-shadow",
  "text-shadow",
]);
const RADIUS_PROPS = new Set([
  "border-radius",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "border-start-start-radius",
  "border-start-end-radius",
  "border-end-start-radius",
  "border-end-end-radius",
]);
const ALLOWED_STATIC_RADIUS = new Set(["0", "0px", "50%", "inherit", "initial", "unset"]);
const ALLOWED_CORNER_VAR_PATTERN = /^var\(--corner-(?:micro|xs|sm|md|lg|xl|2xl|pill)\)$/;
const ALLOWED_SHADOW_VAR_PATTERN = /var\(--(?:elevation|rim|focus|status)-/;
const ALLOWED_BLUR_VALUE_PATTERN = /^blur\(var\(--blur-(?:subtle|scrim|panel)\)\)$/;
const FONT_SIZE_VALUE_PATTERN = /^([0-9.]+)(px|rem|em)$/i;
const FONT_SHORTHAND_KEYWORDS = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "caption",
  "icon",
  "menu",
  "message-box",
  "small-caption",
  "status-bar",
]);
const VAR_NAME_CAPTURE_PATTERN = /var\(\s*(--[a-z0-9-]+)/gi;
const SINGLE_VAR_REFERENCE_PATTERN = /^var\(\s*--[a-z0-9-]+\s*\)$/i;
const THEME_RESET_NAMESPACES = ["color", "radius", "shadow", "blur"];

const DEFAULT_TAILWIND_COLOR_PATTERN =
  /^(?:bg|text|border(?:-[trblxyse])?|ring|inset-ring|outline|fill|stroke|from|via|to|divide(?:-[xy])?|accent|caret|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-\d+)?(?:\/(?:\d+|\[[^\]]+\]))?$/;
const SURFACE_TEXT_COLOR_PATTERN =
  /^text-(?:canvas|sunken|base|panel|elevated|well)(?:\/(?:\d+|\[[^\]]+\]))?!?$/;
const DEFAULT_TAILWIND_BLUR_PATTERN = /^backdrop-blur(?:-(?:xs|sm|md|lg|xl|2xl|3xl))?$/;
const ARBITRARY_RADIUS_OR_SHADOW_OR_BLUR_PATTERN =
  /^(?:rounded(?:-(?:t|r|b|l|tl|tr|br|bl|s|e|ss|se|es|ee))?|shadow|drop-shadow|inset-shadow|text-shadow|backdrop-blur)-\[.+\]$/;
const ARBITRARY_COLOR_PREFIX_PATTERN =
  /^(?:bg|text|border(?:-[trblxyse])?|ring|inset-ring|outline|fill|stroke|from|via|to|divide(?:-[xy])?|accent|caret|decoration)-\[([^\]]+)\](?:\/(?:\d+|\[[^\]]+\]))?$/i;
const ARBITRARY_COLOR_VALUE_PATTERN =
  /^(?:#|rgb\(|rgba\(|hsl\(|hsla\(|oklch\(|oklab\(|color-mix\(|hwb\(|lab\(|lch\(|color:|0_|\d+px_\d+px)/i;
const ARBITRARY_FONT_SIZE_PATTERN = /^text-\[(?:length:)?([0-9.]+)(px|rem|em)\]$/i;

const CSS_NAMED_COLORS = new Set([
  "aliceblue",
  "antiquewhite",
  "aqua",
  "aquamarine",
  "azure",
  "beige",
  "bisque",
  "black",
  "blanchedalmond",
  "blue",
  "blueviolet",
  "brown",
  "burlywood",
  "cadetblue",
  "chartreuse",
  "chocolate",
  "coral",
  "cornflowerblue",
  "cornsilk",
  "crimson",
  "cyan",
  "darkblue",
  "darkcyan",
  "darkgoldenrod",
  "darkgray",
  "darkgreen",
  "darkgrey",
  "darkkhaki",
  "darkmagenta",
  "darkolivegreen",
  "darkorange",
  "darkorchid",
  "darkred",
  "darksalmon",
  "darkseagreen",
  "darkslateblue",
  "darkslategray",
  "darkslategrey",
  "darkturquoise",
  "darkviolet",
  "deeppink",
  "deepskyblue",
  "dimgray",
  "dimgrey",
  "dodgerblue",
  "firebrick",
  "floralwhite",
  "forestgreen",
  "fuchsia",
  "gainsboro",
  "ghostwhite",
  "gold",
  "goldenrod",
  "gray",
  "green",
  "greenyellow",
  "grey",
  "honeydew",
  "hotpink",
  "indianred",
  "indigo",
  "ivory",
  "khaki",
  "lavender",
  "lavenderblush",
  "lawngreen",
  "lemonchiffon",
  "lightblue",
  "lightcoral",
  "lightcyan",
  "lightgoldenrodyellow",
  "lightgray",
  "lightgreen",
  "lightgrey",
  "lightpink",
  "lightsalmon",
  "lightseagreen",
  "lightskyblue",
  "lightslategray",
  "lightslategrey",
  "lightsteelblue",
  "lightyellow",
  "lime",
  "limegreen",
  "linen",
  "magenta",
  "maroon",
  "mediumaquamarine",
  "mediumblue",
  "mediumorchid",
  "mediumpurple",
  "mediumseagreen",
  "mediumslateblue",
  "mediumspringgreen",
  "mediumturquoise",
  "mediumvioletred",
  "midnightblue",
  "mintcream",
  "mistyrose",
  "moccasin",
  "navajowhite",
  "navy",
  "oldlace",
  "olive",
  "olivedrab",
  "orange",
  "orangered",
  "orchid",
  "palegoldenrod",
  "palegreen",
  "paleturquoise",
  "palevioletred",
  "papayawhip",
  "peachpuff",
  "peru",
  "pink",
  "plum",
  "powderblue",
  "purple",
  "rebeccapurple",
  "red",
  "rosybrown",
  "royalblue",
  "saddlebrown",
  "salmon",
  "sandybrown",
  "seagreen",
  "seashell",
  "sienna",
  "silver",
  "skyblue",
  "slateblue",
  "slategray",
  "slategrey",
  "snow",
  "springgreen",
  "steelblue",
  "tan",
  "teal",
  "thistle",
  "tomato",
  "turquoise",
  "violet",
  "wheat",
  "white",
  "whitesmoke",
  "yellow",
  "yellowgreen",
]);

function normalizePath(filePath) {
  return filePath.replaceAll("\\", "/");
}

function walkCssFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const relativePath = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCssFiles(relativePath, output);
    } else if (entry.isFile() && entry.name.endsWith(".css")) {
      output.push(relativePath);
    }
  }
  return output;
}

function stripUrlAndVarNames(value) {
  const withoutUrls = value.replace(/url\([^)]*\)/gi, " ");
  let out = "";
  let idx = 0;
  while (idx < withoutUrls.length) {
    if (withoutUrls.slice(idx, idx + 4).toLowerCase() === "var(") {
      let depth = 1;
      let cursor = idx + 4;
      let commaIdx = -1;
      while (cursor < withoutUrls.length && depth > 0) {
        const ch = withoutUrls[cursor];
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        else if (ch === "," && depth === 1 && commaIdx === -1) commaIdx = cursor;
        cursor++;
      }
      if (commaIdx !== -1 && depth === 0) {
        out += ` ${stripUrlAndVarNames(withoutUrls.slice(commaIdx + 1, cursor - 1))} `;
      } else {
        out += " ";
      }
      idx = cursor;
    } else {
      out += withoutUrls[idx];
      idx++;
    }
  }
  return out;
}

export function findNamedColorOutsideVars(value) {
  const cleaned = stripUrlAndVarNames(value).toLowerCase();
  for (const word of cleaned.split(/[^a-z-]+/)) {
    if (word && CSS_NAMED_COLORS.has(word)) return word;
  }
  return null;
}

export function findColorViolation(prop, rawValue, requireNamedCheck = false) {
  const normalizedProp = prop.toLowerCase();
  if (SKIP_RAW_COLOR_PROPS.has(normalizedProp)) return null;
  const cleanedForHex = rawValue.replace(/url\([^)]*\)/gi, " ");
  const hexOrFunc = RAW_COLOR_FUNCTION_OR_HEX_PATTERN.exec(cleanedForHex);
  if (hexOrFunc) {
    return `禁止裸颜色值 "${hexOrFunc[0]}"`;
  }
  if (requireNamedCheck || NAMED_COLOR_PROPS.has(normalizedProp) || normalizedProp.startsWith("--")) {
    const named = findNamedColorOutsideVars(rawValue);
    if (named) {
      return `禁止命名色 "${named}"`;
    }
  }
  return null;
}

export function findRadiusViolation(rawValue) {
  const normalized = rawValue.replace(/!important/gi, "").trim();
  for (const tok of normalized.split(/[\s/]+/)) {
    if (!tok) continue;
    if (!ALLOWED_STATIC_RADIUS.has(tok) && !ALLOWED_CORNER_VAR_PATTERN.test(tok)) {
      return tok;
    }
  }
  return null;
}

function splitTopLevelCommas(value) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let idx = 0; idx < value.length; idx++) {
    const ch = value[idx];
    if (quote) {
      if (ch === quote && value[idx - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(value.slice(start, idx));
      start = idx + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function extractVarNames(value) {
  return Array.from(value.matchAll(VAR_NAME_CAPTURE_PATTERN)).map((match) => match[1]);
}

function isAllowedShadowVarName(name) {
  return (
    name.startsWith("--elevation-") ||
    name.startsWith("--rim-") ||
    name.startsWith("--focus-") ||
    name.startsWith("--status-")
  );
}

export function findShadowViolation(rawValue) {
  const normalized = rawValue.replace(/!important/gi, "").trim();
  if (
    normalized === "none" ||
    normalized === "inherit" ||
    normalized === "initial" ||
    normalized === "unset"
  ) {
    return null;
  }
  const layers = splitTopLevelCommas(normalized);
  for (const rawLayer of layers) {
    const layer = rawLayer.trim();
    if (!layer) {
      return "禁止空阴影层";
    }
    const cleanedForHex = layer.replace(/url\([^)]*\)/gi, " ");
    if (RAW_COLOR_FUNCTION_OR_HEX_PATTERN.test(cleanedForHex) || findNamedColorOutsideVars(layer)) {
      return "禁止出现裸颜色值";
    }
    const refs = extractVarNames(layer);
    if (refs.length === 0 || !ALLOWED_SHADOW_VAR_PATTERN.test(layer)) {
      return "每一层都必须使用 var(--elevation-*) / var(--rim-*) / var(--focus-*) / var(--status-*)";
    }
    if (refs.some((name) => !isAllowedShadowVarName(name))) {
      return "仅允许引用 --elevation-*/--rim-*/--focus-*/--status-*";
    }
  }
  return null;
}

export function findBlurViolation(rawValue) {
  const normalized = rawValue.replace(/!important/gi, "").trim();
  if (
    normalized === "none" ||
    normalized === "inherit" ||
    normalized === "initial" ||
    normalized === "unset"
  ) {
    return null;
  }
  if (!ALLOWED_BLUR_VALUE_PATTERN.test(normalized)) {
    return "仅允许 none 或 blur(var(--blur-*))";
  }
  return null;
}

function toPxValue(rawNumber, unit) {
  const value = Number(rawNumber);
  if (!Number.isFinite(value)) return null;
  if (unit === "rem" || unit === "em") return value * 16;
  return value;
}

function extractFontShorthandSize(normalized) {
  if (FONT_SHORTHAND_KEYWORDS.has(normalized.toLowerCase())) return null;
  const withoutStrings = normalized.replace(/"[^"]*"|'[^']*'/g, " ");
  const withoutLineHeight = withoutStrings.replace(/\/\s*[^\s,]+/g, " ");
  for (const token of withoutLineHeight.split(/\s+/)) {
    if (!token) continue;
    const cleaned = token.replace(/,$/, "");
    if (FONT_SIZE_VALUE_PATTERN.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

export function findSub11pxFontSize(prop, rawValue) {
  const normalizedProp = prop.toLowerCase();
  if (normalizedProp !== "font-size" && normalizedProp !== "font") return null;
  const normalized = rawValue.replace(/!important/gi, "").trim();
  const candidate =
    normalizedProp === "font" ? extractFontShorthandSize(normalized) : normalized;
  if (!candidate) return null;
  const match = FONT_SIZE_VALUE_PATTERN.exec(candidate);
  if (!match) return null;
  const pxValue = toPxValue(match[1], match[2].toLowerCase());
  if (pxValue !== null && pxValue < 11) {
    return candidate;
  }
  return null;
}

function stripTailwindVariantPrefix(token) {
  let bracketDepth = 0;
  let lastColon = -1;
  for (let idx = 0; idx < token.length; idx++) {
    const ch = token[idx];
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === ":" && bracketDepth === 0) lastColon = idx;
  }
  const base = lastColon >= 0 ? token.slice(lastColon + 1) : token;
  return base.replace(/^!/, "").replace(/!$/, "");
}

function normalizeTailwindArbitraryValue(rawValue) {
  return rawValue.replace(/(?<!\\)_/g, " ").replaceAll("\\_", "_").trim();
}

function hasBaseUiDataVariantLeak(rawToken) {
  return (
    BASE_UI_DATA_VARIANT_PATTERN.test(rawToken) ||
    BASE_UI_ARBITRARY_DATA_TOKEN_PATTERN.test(rawToken)
  );
}

function isArbitraryVisualToken(baseToken) {
  if (DEFAULT_TAILWIND_BLUR_PATTERN.test(baseToken)) return true;
  if (ARBITRARY_RADIUS_OR_SHADOW_OR_BLUR_PATTERN.test(baseToken)) return true;
  const colorMatch = ARBITRARY_COLOR_PREFIX_PATTERN.exec(baseToken);
  if (!colorMatch) return false;
  const rawInner = colorMatch[1].trim();
  if (ARBITRARY_COLOR_VALUE_PATTERN.test(rawInner)) return true;
  const normalizedInner = normalizeTailwindArbitraryValue(rawInner);
  const cleanedForHex = normalizedInner.replace(/url\([^)]*\)/gi, " ");
  if (RAW_COLOR_FUNCTION_OR_HEX_PATTERN.test(cleanedForHex)) return true;
  return findNamedColorOutsideVars(normalizedInner) !== null;
}

function findArbitraryPropertyViolation(baseToken) {
  if (!baseToken.startsWith("[") || !baseToken.endsWith("]")) return null;
  const inner = baseToken.slice(1, -1);
  const colonIdx = inner.indexOf(":");
  if (colonIdx <= 0) return null;
  const rawProp = inner.slice(0, colonIdx).trim();
  if (!/^(?:--)?[a-z][a-z0-9-]*$/i.test(rawProp)) return null;

  const prop = rawProp.toLowerCase();
  const cssValue = normalizeTailwindArbitraryValue(inner.slice(colonIdx + 1));

  if (prop === "box-shadow" || prop === "text-shadow") {
    const shadowErr = findShadowViolation(cssValue);
    return shadowErr ? `任意阴影属性 (${shadowErr})` : null;
  }
  if (prop === "backdrop-filter" || prop === "-webkit-backdrop-filter") {
    const blurErr = findBlurViolation(cssValue);
    return blurErr ? `任意模糊属性 (${blurErr})` : null;
  }
  if (RADIUS_PROPS.has(prop)) {
    const badRadius = findRadiusViolation(cssValue);
    return badRadius ? `任意圆角属性 "${badRadius}"` : null;
  }
  if (prop === "font-size" || prop === "font") {
    const sub11 = findSub11pxFontSize(prop, cssValue);
    if (sub11) return `<11px 字号 "${sub11}"`;
  }
  const colorErr = findColorViolation(prop, cssValue);
  if (colorErr) return `任意颜色属性 (${colorErr})`;
  return null;
}

export function inspectTailwindClassString(rawText, options, seenTokens, failures) {
  const { location, allowBaseUiData = true } = options;
  for (const rawToken of rawText.split(/\s+/)) {
    if (!rawToken || seenTokens.has(rawToken)) continue;

    if (!allowBaseUiData && hasBaseUiDataVariantLeak(rawToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[base-ui-only-in-ui] 禁止在 src/components/ui/ 之外使用 Base UI 私有数据属性变体 "${rawToken}": ${location}`,
      );
      continue;
    }

    const baseToken = stripTailwindVariantPrefix(rawToken);
    if (!baseToken) continue;

    if (DEFAULT_TAILWIND_COLOR_PATTERN.test(baseToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-unconstrained-tailwind] 禁止使用默认 Tailwind 物理色类 "${rawToken}": ${location}（请改用 tokens.css 语义色类）`,
      );
      continue;
    }

    if (SURFACE_TEXT_COLOR_PATTERN.test(baseToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-unconstrained-tailwind] 禁止将表面色 token "${rawToken}" 用作文字类: ${location}（例如 text-base 在本仓解析为 --color-base 背景色而非 16px 字号；请改用 text-[16px] 与 text-ink-primary / text-ink-inverse）`,
      );
      continue;
    }

    const arbitraryPropErr = findArbitraryPropertyViolation(baseToken);
    if (arbitraryPropErr) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-unconstrained-tailwind] 禁止使用未受约束的任意属性类 "${rawToken}": ${location}（${arbitraryPropErr}）`,
      );
      continue;
    }

    if (isArbitraryVisualToken(baseToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-unconstrained-tailwind] 禁止使用视觉 arbitrary 或默认模糊类 "${rawToken}": ${location}（请改用 @theme inline 闭集类或语义原语）`,
      );
      continue;
    }

    const fontMatch = ARBITRARY_FONT_SIZE_PATTERN.exec(baseToken);
    if (fontMatch) {
      const px = toPxValue(fontMatch[1], fontMatch[2].toLowerCase());
      if (px !== null && px < 11) {
        seenTokens.add(rawToken);
        failures.push(
          `[no-unconstrained-tailwind] 禁止 <11px 字号类 "${rawToken}": ${location}`,
        );
      }
    }
  }
}

function isInsideThemeAtRule(node) {
  let parent = node.parent;
  while (parent) {
    if (parent.type === "atrule" && parent.name === "theme") return true;
    parent = parent.parent;
  }
  return false;
}

function isTokenDefinitionDecl(decl) {
  if (!decl.prop.startsWith("--")) return false;
  let parent = decl.parent;
  while (parent) {
    if (parent.type === "rule") {
      const sel = parent.selector ?? "";
      if (sel.includes(":root") || sel.includes("[data-theme")) return true;
    }
    if (parent.type === "atrule" && parent.name === "theme") return true;
    parent = parent.parent;
  }
  return false;
}

function checkRawColorDecl(decl, file, line, failures) {
  const err = findColorViolation(decl.prop, decl.value);
  if (err) {
    failures.push(`[no-raw-color] ${file}:${line} ${err} (${decl.prop})`);
  }
}

function checkRawRadiusDecl(decl, file, line, failures) {
  if (!RADIUS_PROPS.has(decl.prop.toLowerCase())) return;
  const normalized = decl.value.replace(/!important/gi, "").trim();
  for (const tok of normalized.split(/[\s/]+/)) {
    if (!tok) continue;
    if (!ALLOWED_STATIC_RADIUS.has(tok) && !ALLOWED_CORNER_VAR_PATTERN.test(tok)) {
      failures.push(
        `[no-raw-radius] ${file}:${line} 未登记 ${decl.prop} "${tok}"（仅允许 0/0px/50%/inherit/var(--corner-*)）`,
      );
    }
  }
}

function checkRawShadowDecl(decl, file, line, failures) {
  const prop = decl.prop.toLowerCase();
  if (prop !== "box-shadow" && prop !== "text-shadow") return;
  const err = findShadowViolation(decl.value);
  if (err) {
    failures.push(`[no-raw-shadow] ${file}:${line} ${decl.prop} ${err}`);
  }
}

function checkRawBlurDecl(decl, file, line, failures) {
  const prop = decl.prop.toLowerCase();
  if (prop !== "backdrop-filter" && prop !== "-webkit-backdrop-filter") return;
  const err = findBlurViolation(decl.value);
  if (err) {
    failures.push(`[no-raw-blur] ${file}:${line} ${decl.prop} ${err}`);
  }
}

function checkSub11pxFontDecl(decl, file, line, failures) {
  const badSize = findSub11pxFontSize(decl.prop, decl.value);
  if (badSize) {
    failures.push(`[no-sub-11px-font] ${file}:${line} ${decl.prop} "${badSize}" 小于 11px`);
  }
}

function checkThemeDeclValue(decl, namespace, file, line, failures) {
  const val = decl.value.trim();
  const valLower = val.toLowerCase();

  if (namespace === "color") {
    if (valLower === "transparent" || valLower === "currentcolor") return;
    if (findColorViolation(decl.prop, val, true) || !/var\(\s*--[a-z0-9-]+/i.test(val)) {
      failures.push(
        `[no-raw-color] ${file}:${line} @theme inline 中的 ${decl.prop} 不得写死物理色`,
      );
    }
    return;
  }

  if (namespace === "radius") {
    const isAllowedNone =
      decl.prop === "--radius-none" && (valLower === "0" || valLower === "0px" || valLower === "none");
    const isAllowedFull =
      decl.prop === "--radius-full" &&
      (valLower === "9999px" || valLower === "50%" || valLower === "full");
    if (!isAllowedNone && !isAllowedFull && !SINGLE_VAR_REFERENCE_PATTERN.test(val)) {
      failures.push(
        `[no-raw-radius] ${file}:${line} @theme inline 中的 ${decl.prop} 不得写死物理圆角`,
      );
    }
    return;
  }

  if (namespace === "shadow") {
    if (valLower !== "none" && !SINGLE_VAR_REFERENCE_PATTERN.test(val)) {
      failures.push(
        `[no-raw-shadow] ${file}:${line} @theme inline 中的 ${decl.prop} 不得写死物理阴影`,
      );
    }
    return;
  }

  if (namespace === "blur") {
    if (valLower !== "none" && !SINGLE_VAR_REFERENCE_PATTERN.test(val)) {
      failures.push(
        `[no-raw-blur] ${file}:${line} @theme inline 中的 ${decl.prop} 不得写死物理模糊`,
      );
    }
  }
}

function checkTokensThemeBlock(root, file, failures) {
  const inlineThemes = [];
  root.walkAtRules("theme", (atRule) => {
    const tokens = (atRule.params ?? "").trim().split(/\s+/);
    if (tokens.includes("inline")) {
      inlineThemes.push(atRule);
    }
  });

  if (inlineThemes.length === 0) {
    failures.push(`[theme-namespace-reset] ${file}:1 tokens.css 必须声明 @theme inline`);
    return;
  }

  for (const themeRule of inlineThemes) {
    const seenReset = new Set();
    const themeLine = themeRule.source?.start?.line ?? 1;

    themeRule.each((node) => {
      if (node.type !== "decl") return;
      const line = node.source?.start?.line ?? themeLine;

      for (const refName of extractVarNames(node.value)) {
        if (refName === node.prop) {
          failures.push(
            `[theme-self-ref] ${file}:${line} @theme inline 中的 ${node.prop} 禁止自引用`,
          );
        }
      }

      const resetMatch = /^--(color|radius|shadow|blur)-\*$/.exec(node.prop);
      if (resetMatch) {
        if (node.value.trim().toLowerCase() === "initial") {
          seenReset.add(resetMatch[1]);
        } else {
          failures.push(
            `[theme-namespace-reset] ${file}:${line} @theme inline 中的 ${node.prop} 必须设为 initial`,
          );
        }
        return;
      }

      const nsMatch = /^--(color|radius|shadow|blur)-/.exec(node.prop);
      if (!nsMatch) return;
      const namespace = nsMatch[1];
      if (!seenReset.has(namespace)) {
        failures.push(
          `[theme-namespace-reset] ${file}:${line} @theme inline 中的 ${node.prop} 必须置于 --${namespace}-*: initial 之后`,
        );
      }
      checkThemeDeclValue(node, namespace, file, line, failures);
    });

    for (const namespace of THEME_RESET_NAMESPACES) {
      if (!seenReset.has(namespace)) {
        failures.push(
          `[theme-namespace-reset] ${file}:${themeLine} @theme inline 缺少 --${namespace}-*: initial 重置声明`,
        );
      }
    }
  }
}

function checkTokensNonInlineThemeDecls(decl, file, line, failures) {
  if (!isInsideThemeAtRule(decl)) return;
  const tokens = (decl.parent?.params ?? "").trim().split(/\s+/);
  if (tokens.includes("inline")) return;
  if (decl.prop.endsWith("-*")) return;
  const nsMatch = /^--(color|radius|shadow|blur)-/.exec(decl.prop);
  if (nsMatch) {
    checkThemeDeclValue(decl, nsMatch[1], file, line, failures);
  }
}

function checkBaseUiLeakInDecl(decl, file, line, failures) {
  for (const varName of BASE_UI_CSS_VARS) {
    if (decl.value.includes(varName)) {
      failures.push(
        `[no-base-ui-data-in-feature-css] ${file}:${line} 业务样式禁止引用 Base UI 变量 ${varName}`,
      );
    }
  }
}

function parseEntryImportSpecifier(params) {
  const match =
    /^(?:"([^"]+)"|'([^']+)'|url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\))/.exec(
      params.trim(),
    );
  if (!match) return null;
  const rawTarget = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
  if (!rawTarget) return null;
  if (rawTarget === "tailwindcss") return "tailwindcss";
  return path.posix.normalize(path.posix.join("src", rawTarget));
}

function inspectEntryStylesheet(root, file, failures) {
  const imports = [];
  const seenImports = new Set();

  for (const node of root.nodes ?? []) {
    if (node.type === "comment") continue;
    const line = node.source?.start?.line ?? 1;
    if (node.type !== "atrule" || node.name !== "import") {
      failures.push(`[style-entry-import-only] ${file}:${line} src/style.css 仅允许 @import`);
      continue;
    }
    const target = parseEntryImportSpecifier(node.params ?? "");
    if (!target) {
      failures.push(`[style-entry-import-order] ${file}:${line} 无法解析 @import 语句`);
      continue;
    }
    if (seenImports.has(target)) {
      failures.push(`[style-entry-import-order] ${file}:${line} 重复导入 "${target}"`);
      continue;
    }
    seenImports.add(target);
    imports.push({ target, line });
  }

  if (imports.length === 0) {
    failures.push(`[style-entry-missing-import] ${file}:1 src/style.css 缺少样式导入`);
    return;
  }

  if (imports[0].target !== "tailwindcss") {
    failures.push(
      `[style-entry-import-order] ${file}:${imports[0].line} 首条 @import 必须为 "tailwindcss"`,
    );
  }
  if (imports[1]?.target !== "src/styles/tokens.css") {
    const line = imports[1]?.line ?? 1;
    failures.push(
      `[style-entry-import-order] ${file}:${line} "@import \\"tailwindcss\\"" 后必须紧随 "./styles/tokens.css"`,
    );
  }
  const lastImport = imports[imports.length - 1];
  if (lastImport.target !== "src/styles/responsive.css") {
    failures.push(
      `[style-entry-import-order] ${file}:${lastImport.line} 末条 @import 必须为 "./styles/responsive.css"`,
    );
  }

  for (const item of imports) {
    if (item.target !== "tailwindcss" && !ALLOWED_STYLE_FILES.has(item.target)) {
      failures.push(
        `[css-file-budget] ${file}:${item.line} 禁止导入未定稿样式文件 "${item.target}"`,
      );
    }
  }

  for (const requiredFile of ALLOWED_STYLE_FILES) {
    if (!seenImports.has(requiredFile)) {
      failures.push(
        `[style-entry-missing-import] ${file}:1 src/style.css 缺少导入 "./${requiredFile.slice("src/".length)}"`,
      );
    }
  }
}

export function inspectStylesheet(source, rawFile) {
  const file = normalizePath(rawFile);
  const failures = [];
  let root;
  try {
    root = postcss.parse(source, { from: file });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`[css-parse-error] ${file}: ${message}`);
    return failures;
  }

  const isTokensFile = file === "src/styles/tokens.css";
  const isEntryFile = file === "src/style.css";
  const isPrimitivesFile = file === "src/styles/ui-primitives.css";

  if (isEntryFile) {
    inspectEntryStylesheet(root, file, failures);
    return failures;
  }

  if (isTokensFile) {
    checkTokensThemeBlock(root, file, failures);
  }

  root.walkRules((rule) => {
    if (isPrimitivesFile) return;
    const line = rule.source?.start?.line ?? 1;
    const selector = rule.selector ?? "";
    if (BASE_UI_DATA_SELECTOR_PATTERN.test(selector)) {
      failures.push(
        `[no-base-ui-data-in-feature-css] ${file}:${line} 业务样式禁止引用 Base UI 私有属性选择器 "${selector.trim()}"`,
      );
    }
    for (const varName of BASE_UI_CSS_VARS) {
      if (selector.includes(varName)) {
        failures.push(
          `[no-base-ui-data-in-feature-css] ${file}:${line} 业务样式禁止引用 Base UI 变量 ${varName}`,
        );
      }
    }
  });

  root.walkAtRules("apply", (atRule) => {
    const line = atRule.source?.start?.line ?? 1;
    const rawParams = (atRule.params ?? "").replace(/\s+!important\s*$/i, "").trim();
    if (!rawParams) return;
    inspectTailwindClassString(
      rawParams,
      { location: `${file}:${line}`, allowBaseUiData: isPrimitivesFile },
      new Set(),
      failures,
    );
  });

  root.walkDecls((decl) => {
    const line = decl.source?.start?.line ?? 1;

    if (!isPrimitivesFile) {
      checkBaseUiLeakInDecl(decl, file, line, failures);
    }

    if (isTokensFile && isTokenDefinitionDecl(decl)) {
      checkTokensNonInlineThemeDecls(decl, file, line, failures);
      return;
    }

    checkRawColorDecl(decl, file, line, failures);
    checkRawRadiusDecl(decl, file, line, failures);
    checkRawShadowDecl(decl, file, line, failures);
    checkRawBlurDecl(decl, file, line, failures);
    checkSub11pxFontDecl(decl, file, line, failures);
  });

  checkHoverActiveSpecificity(root, file, failures);

  return failures;
}

function countClassLayerSpecificity(selector) {
  const stripped = selector.replace(/:where\([^)]*\)/g, "").replace(/::[a-z-]+/g, "");
  const classes = (stripped.match(/\.[a-zA-Z0-9_-]+/g) || []).length;
  const attrs = (stripped.match(/\[[^\]]+\]/g) || []).length;
  const pseudos = (stripped.match(/:(?!not\b|is\b|where\b)[a-z-]+/g) || []).length;
  return classes + attrs + pseudos;
}

function checkHoverActiveSpecificity(root, file, failures) {
  const activeByBase = new Map();
  const hoverByBase = new Map();
  const explicitActiveHover = new Set();

  root.walkRules((rule) => {
    const props = new Set();
    rule.walkDecls((decl) => {
      if (decl.prop === "background" || decl.prop === "background-color") props.add("background");
      if (decl.prop === "color") props.add("color");
    });
    if (props.size === 0) return;

    const line = rule.source?.start?.line ?? 1;
    for (const rawSel of rule.selectors ?? []) {
      const sel = rawSel.trim();
      const activeMatch = sel.match(/^(\.[a-z][a-z0-9_-]*)\.is-active$/);
      if (activeMatch) {
        activeByBase.set(activeMatch[1], {
          line,
          sel,
          spec: countClassLayerSpecificity(sel),
          props,
        });
      }
      const activeHoverMatch = sel.match(/^(\.[a-z][a-z0-9_-]*)(?:\.is-active:hover|:hover\.is-active)/);
      if (activeHoverMatch) {
        explicitActiveHover.add(activeHoverMatch[1]);
      }
      const hoverMatch = sel.match(
        /^(\.[a-z][a-z0-9_-]*)(:hover(?::not\([^)]+\))*|:not\([^)]+\):hover(?::not\([^)]+\))*)$/,
      );
      if (hoverMatch && !sel.includes(":not(.is-active)")) {
        const base = hoverMatch[1];
        const entries = hoverByBase.get(base) ?? [];
        entries.push({ line, sel, spec: countClassLayerSpecificity(sel), props });
        hoverByBase.set(base, entries);
      }
    }
  });

  for (const [base, active] of activeByBase) {
    if (explicitActiveHover.has(base)) continue;
    for (const hover of hoverByBase.get(base) ?? []) {
      const overlaps = Array.from(hover.props).filter((prop) => active.props.has(prop));
      if (overlaps.length === 0) continue;
      if (hover.spec > active.spec || (hover.spec === active.spec && hover.line > active.line)) {
        failures.push(
          `[hover-overrides-active] ${file}:${hover.line} "${hover.sel}" 特异性覆盖了 ${file}:${active.line} "${active.sel}" 的 ${overlaps.join("/")}（请补 :not(.is-active) 或显式定义 .is-active:hover）`,
        );
      }
    }
  }
}

export function prepareCssForTestDom(source) {
  const root = postcss.parse(source);
  root.walkAtRules((atRule) => {
    if (atRule.name === "layer") {
      if (atRule.nodes && atRule.nodes.length > 0) {
        atRule.replaceWith(atRule.nodes);
      } else {
        atRule.remove();
      }
    } else if (atRule.name === "property" || atRule.name === "supports") {
      atRule.remove();
    }
  });
  return root.toString();
}

export function checkCssFileBudget(files) {
  const failures = [];
  for (const rawFile of files) {
    const file = normalizePath(rawFile);
    if (file === "src/style.css") continue;
    if (!ALLOWED_STYLE_FILES.has(file)) {
      failures.push(
        `[css-file-budget] 非定稿样式文件 "${file}"（仅允许 src/style.css 与 src/styles/ 下定稿的 9 个 CSS 文件）`,
      );
    }
  }
  return failures;
}

if (import.meta.main) {
  const cliTargets = process.argv.slice(2).map(normalizePath).filter(Boolean);
  const fullRepoScan = cliTargets.length === 0;
  const targets = fullRepoScan ? walkCssFiles("src").sort() : cliTargets;
  const failures = [];

  if (fullRepoScan) {
    failures.push(...checkCssFileBudget(targets));
  }

  for (const file of targets) {
    if (!fs.existsSync(file)) {
      failures.push(`[missing-file] 样式文件不存在: ${file}`);
      continue;
    }
    const source = fs.readFileSync(file, "utf8");
    failures.push(...inspectStylesheet(source, file));
  }

  if (failures.length > 0) {
    process.stderr.write(`${failures.join("\n")}\n`);
    process.exit(1);
  }
}
