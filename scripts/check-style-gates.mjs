/**
 * 设计系统 CSS AST 门禁（基于 postcss 解析，零白名单）
 *
 * 强制守卫样式约束：
 * 1. no-raw-color：禁止裸 #hex / rgb / hsl / oklch / oklab 与命名色（tokens.css :root 定义除外）
 * 2. no-raw-radius：border-radius 仅允许 0 / 0px / 50% / inherit / var(--corner-*)
 * 3. no-raw-shadow：box-shadow / text-shadow 按顶层逗号逐层校验，仅允许 none / inherit / var(--elevation-*) / var(--rim-*) / var(--focus-*) / var(--status-*)
 * 4. no-raw-blur：backdrop-filter / -webkit-backdrop-filter 仅允许 none / blur(var(--blur-*))
 * 5. no-sub-11px-font：font-size 与 font 简写字号不得小于 11px
 * 6. no-base-ui-data-in-feature-css：仅 ui-primitives.css 内命中 .ui-* / .media-scrubber* 的选择器允许引用 Base UI 私有属性与变量
 * 7. ui-primitives-prefix-whitelist：ui-primitives.css 仅允许登记共享前缀（.ui-* / .media-scrubber* / .volume-* / .effort-level* / .ink-color* / .spin / .is-*）
 * 8. css-file-budget & style-entry：src/style.css 严格校验导入顺序与完整性；src/styles/ 仅允许定稿的 11 个 CSS 文件
 * 9. @theme inline 约束与 @apply 视觉工具类校验
 * 10. no-duplicate-selector：禁止同作用域规则间存在同名属性取值冲突（豁免紧邻的同组单选择器成员特化）
 * 11. css-file-size-warning：CLI 扫描单文件超过 1200 行时输出非阻断拆分建议
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireFromVite = createRequire(import.meta.resolve("vite"));
const postcss = requireFromVite("postcss");

export const ALLOWED_STYLE_FILES = new Set([
  "src/styles/tokens.css",
  "src/styles/ui-primitives.css",
  "src/styles/viewer.css",
  "src/styles/editors.css",
  "src/styles/canvas.css",
  "src/styles/nodes.css",
  "src/styles/text-editor.css",
  "src/styles/configuration.css",
  "src/styles/library.css",
  "src/styles/workspace-hud.css",
  "src/styles/responsive.css",
]);

const BASE_UI_PRIMITIVE_SELECTOR_PATTERN = /(?:\.ui-[a-z0-9_-]+|\.media-scrubber(?:-[a-z0-9_-]+)?)/;
const UI_PRIMITIVE_ALLOWED_CLASS_PATTERN =
  /^\.(?:ui-|media-scrubber|volume-|effort-level|ink-color|spin$|is-)/;
// PopoverTrigger 打开态规则需排除调用方传入的这两个 @theme inline 语义工具类
const UI_PRIMITIVE_ALLOWED_NOT_UTILITY_CLASSES = new Set([".bg-accent", ".text-ink-inverse"]);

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
const ARBITRARY_SPACING_OR_CONTROL_HEIGHT_PATTERN =
  /^-?(?:h|size|p|px|py|pt|pr|pb|pl|ps|pe|pbs|pbe|m|mx|my|mt|mr|mb|ml|ms|me|mbs|mbe|gap|gap-x|gap-y|space-x|space-y)-\[(?:length:)?((?:(?:-?[0-9.]+(?:px|rem|em)|0)_)*(?:-?[0-9.]+(?:px|rem|em)|0))\]$/i;
const ARBITRARY_LENGTH_UNIT_PATTERN = /(?:px|rem|em)/i;
const ARBITRARY_SPACING_OR_HEIGHT_PROPS = new Set([
  "height",
  "block-size",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-inline",
  "padding-inline-start",
  "padding-inline-end",
  "padding-block",
  "padding-block-start",
  "padding-block-end",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "margin-block",
  "margin-block-start",
  "margin-block-end",
  "gap",
  "row-gap",
  "column-gap",
]);
const DYNAMIC_CSS_FUNC_PATTERN = /(?:calc|min|max|clamp|var)\(/gi;
const LENGTH_TOKEN_PATTERN = /^-?([0-9]*\.?[0-9]+)(?:px|rem|em)$/i;

function isArbitrarySpacingOrControlHeight(baseToken) {
  const match = ARBITRARY_SPACING_OR_CONTROL_HEIGHT_PATTERN.exec(baseToken);
  return Boolean(match && ARBITRARY_LENGTH_UNIT_PATTERN.test(match[1]));
}

function stripDynamicCssFunctions(value) {
  let out = "";
  let idx = 0;
  while (idx < value.length) {
    DYNAMIC_CSS_FUNC_PATTERN.lastIndex = idx;
    const match = DYNAMIC_CSS_FUNC_PATTERN.exec(value);
    if (!match) {
      out += value.slice(idx);
      break;
    }
    const prev = match.index > 0 ? value[match.index - 1] : "";
    if (/[a-z0-9_-]/i.test(prev)) {
      out += value.slice(idx, match.index + match[0].length);
      idx = match.index + match[0].length;
      continue;
    }
    out += value.slice(idx, match.index);
    let depth = 1;
    let cursor = match.index + match[0].length;
    while (cursor < value.length && depth > 0) {
      if (value[cursor] === "(") depth++;
      else if (value[cursor] === ")") depth--;
      cursor++;
    }
    out += " ";
    idx = cursor;
  }
  return out;
}

function isArbitraryLengthValue(cssValue) {
  const cleaned = stripDynamicCssFunctions(cssValue);
  for (const token of cleaned.split(/[\s_]+/)) {
    if (!token) continue;
    const match = LENGTH_TOKEN_PATTERN.exec(token);
    if (match && Number.parseFloat(match[1]) !== 0) {
      return true;
    }
  }
  return false;
}

const CSS_NAMED_COLORS = new Set([
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
  "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse",
  "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue", "darkcyan",
  "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta",
  "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen",
  "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise", "darkviolet", "deeppink",
  "deepskyblue", "dimgray", "dimgrey", "dodgerblue", "firebrick", "floralwhite", "forestgreen",
  "fuchsia", "gainsboro", "ghostwhite", "gold", "goldenrod", "gray", "green", "greenyellow",
  "grey", "honeydew", "hotpink", "indianred", "indigo", "ivory", "khaki", "lavender",
  "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral", "lightcyan",
  "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink", "lightsalmon",
  "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue",
  "lightyellow", "lime", "limegreen", "linen", "magenta", "maroon", "mediumaquamarine",
  "mediumblue", "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue",
  "mediumspringgreen", "mediumturquoise", "mediumvioletred", "midnightblue", "mintcream",
  "mistyrose", "moccasin", "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange",
  "orangered", "orchid", "palegoldenrod", "palegreen", "paleturquoise", "palevioletred",
  "papayawhip", "peachpuff", "peru", "pink", "plum", "powderblue", "purple", "rebeccapurple",
  "red", "rosybrown", "royalblue", "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell",
  "sienna", "silver", "skyblue", "slateblue", "slategray", "slategrey", "snow", "springgreen",
  "steelblue", "tan", "teal", "thistle", "tomato", "turquoise", "violet", "wheat", "white",
  "whitesmoke", "yellow", "yellowgreen",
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
    if (sub11) return { rule: "no-unconstrained-tailwind", detail: `<11px 字号 "${sub11}"` };
  }
  if (ARBITRARY_SPACING_OR_HEIGHT_PROPS.has(prop) && isArbitraryLengthValue(cssValue)) {
    return {
      rule: "no-arbitrary-spacing-or-control-height",
      detail: `任意像素间距或控件高度属性 "${prop}: ${cssValue}"`,
    };
  }
  const colorErr = findColorViolation(prop, cssValue);
  if (colorErr) return { rule: "no-unconstrained-tailwind", detail: `任意颜色属性 (${colorErr})` };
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

    if (isArbitrarySpacingOrControlHeight(baseToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-arbitrary-spacing-or-control-height] 禁止使用任意像素/rem/em 控件高度或间距类 "${rawToken}": ${location}（请改用标准 Tailwind 刻度或 tokens.css --control-h-* / --space-*）`,
      );
      continue;
    }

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
        `[${arbitraryPropErr.rule}] 禁止使用未受约束的任意属性类 "${rawToken}": ${location}（${arbitraryPropErr.detail}）`,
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

function isBaseUiPrimitiveSelector(selector) {
  return BASE_UI_PRIMITIVE_SELECTOR_PATTERN.test(selector);
}

function findEnclosingRule(node) {
  let parent = node.parent;
  while (parent) {
    if (parent.type === "rule") return parent;
    parent = parent.parent;
  }
  return null;
}

function ruleAllowsBaseUi(node, isPrimitivesFile) {
  if (!isPrimitivesFile) return false;
  const rule = findEnclosingRule(node);
  const selectors = rule?.selectors ?? [];
  return selectors.length > 0 && selectors.every((sel) => isBaseUiPrimitiveSelector(sel.trim()));
}

function checkUiPrimitivesSelectorClasses(selector, file, line, failures) {
  const notDepthStack = [];
  let parenDepth = 0;
  let quote = null;
  for (let idx = 0; idx < selector.length; idx++) {
    const ch = selector[idx];
    if (quote) {
      if (ch === quote && selector[idx - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (selector.slice(idx, idx + 5) === ":not(") {
      notDepthStack.push(parenDepth + 1);
      parenDepth++;
      idx += 4;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      if (notDepthStack.length > 0 && notDepthStack[notDepthStack.length - 1] === parenDepth) {
        notDepthStack.pop();
      }
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (ch !== ".") continue;
    const match = /^\.[a-zA-Z_][a-zA-Z0-9_-]*/.exec(selector.slice(idx));
    if (!match) continue;
    const className = match[0];
    idx += className.length - 1;
    if (UI_PRIMITIVE_ALLOWED_CLASS_PATTERN.test(className)) continue;
    if (notDepthStack.length > 0 && UI_PRIMITIVE_ALLOWED_NOT_UTILITY_CLASSES.has(className)) {
      continue;
    }
    failures.push(
      `[ui-primitives-prefix-whitelist] ${file}:${line} ui-primitives.css 仅允许共享原语类前缀，禁止写入业务类 "${className}"`,
    );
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
    const line = rule.source?.start?.line ?? 1;
    for (const rawSelector of rule.selectors ?? []) {
      const selector = rawSelector.trim();
      if (!selector) continue;
      if (isPrimitivesFile) {
        checkUiPrimitivesSelectorClasses(selector, file, line, failures);
      }
      if (isPrimitivesFile && isBaseUiPrimitiveSelector(selector)) continue;
      if (BASE_UI_DATA_SELECTOR_PATTERN.test(selector)) {
        failures.push(
          `[no-base-ui-data-in-feature-css] ${file}:${line} 业务样式禁止引用 Base UI 私有属性选择器 "${selector}"`,
        );
      }
      for (const varName of BASE_UI_CSS_VARS) {
        if (selector.includes(varName)) {
          failures.push(
            `[no-base-ui-data-in-feature-css] ${file}:${line} 业务样式禁止引用 Base UI 变量 ${varName}`,
          );
        }
      }
    }
  });

  root.walkAtRules("apply", (atRule) => {
    const line = atRule.source?.start?.line ?? 1;
    const rawParams = (atRule.params ?? "").replace(/\s+!important\s*$/i, "").trim();
    if (!rawParams) return;
    inspectTailwindClassString(
      rawParams,
      { location: `${file}:${line}`, allowBaseUiData: ruleAllowsBaseUi(atRule, isPrimitivesFile) },
      new Set(),
      failures,
    );
  });

  root.walkDecls((decl) => {
    const line = decl.source?.start?.line ?? 1;

    if (!ruleAllowsBaseUi(decl, isPrimitivesFile)) {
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
  checkDuplicateSelectors(root, file, failures);

  return failures;
}

function countClassLayerSpecificity(selector) {
  const stripped = selector.replace(/:where\([^)]*\)/g, "").replace(/::[a-z-]+/g, "");
  const classes = (stripped.match(/\.[a-zA-Z0-9_-]+/g) || []).length;
  const attrs = (stripped.match(/\[[^\]]+\]/g) || []).length;
  const pseudos = (stripped.match(/:(?!not\b|is\b|where\b)[a-z-]+/g) || []).length;
  return classes + attrs + pseudos;
}

const CSS_FILE_SIZE_WARN_LINES = 1200;
const SCOPE_AT_RULE_NAMES = new Set([
  "layer",
  "media",
  "supports",
  "container",
  "keyframes",
  "-webkit-keyframes",
  "starting-style",
  "scope",
]);

function countLines(source) {
  if (source.length === 0) return 0;
  const lines = source.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

function buildRuleScopeKey(rule) {
  const parts = [];
  let parent = rule.parent;
  while (parent) {
    if (parent.type === "atrule") {
      const name = (parent.name ?? "").toLowerCase();
      if (SCOPE_AT_RULE_NAMES.has(name)) {
        const params = (parent.params ?? "").trim().replace(/\s+/g, " ");
        parts.push(params ? `@${name} ${params}` : `@${name}`);
      }
    } else if (parent.type === "rule") {
      parts.push(`&(${(parent.selector ?? "").trim().replace(/\s+/g, " ")})`);
    }
    parent = parent.parent;
  }
  return parts.reverse().join(" > ");
}

function collectDirectDecls(rule) {
  const props = new Map();
  rule.each((node) => {
    if (node.type !== "decl") return;
    const prop = node.prop.startsWith("--") ? node.prop : node.prop.toLowerCase();
    const baseValue = node.value.trim().replace(/\s+/g, " ");
    props.set(prop, node.important ? `${baseValue} !important` : baseValue);
  });
  return props;
}

function checkDuplicateSelectors(root, file, failures) {
  const rulesByScope = new Map();
  const historyByKey = new Map();

  root.walkRules((rule) => {
    const selectors = (rule.selectors ?? [])
      .map((rawSel) => rawSel.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    if (selectors.length === 0) return;

    const selectorSet = new Set(selectors);
    const props = collectDirectDecls(rule);
    if (props.size === 0) return;

    const scopeKey = buildRuleScopeKey(rule);
    let scopeRules = rulesByScope.get(scopeKey);
    if (!scopeRules) {
      scopeRules = [];
      rulesByScope.set(scopeKey, scopeRules);
    }

    const line = rule.source?.start?.line ?? 1;
    const record = { scopeIndex: scopeRules.length, line, selectorSet, props };

    for (const sel of selectorSet) {
      const key = `${scopeKey}\0${sel}`;
      const previous = historyByKey.get(key) ?? [];
      for (const prev of previous) {
        const conflicts = [];
        for (const [prop, val] of props) {
          if (prev.props.has(prop) && prev.props.get(prop) !== val) {
            conflicts.push(`${prop}: ${prev.props.get(prop)} vs ${val}`);
          }
        }
        if (conflicts.length === 0) continue;
        // 放行紧跟在逗号组合规则后的同组单选择器成员特化块（如 .a, .b 后连续写 .a 与 .b）
        const isGroupedSpecialization =
          prev.selectorSet.size > 1 &&
          record.selectorSet.size === 1 &&
          scopeRules.slice(prev.scopeIndex + 1, record.scopeIndex).every((mid) => {
            if (mid.selectorSet.size !== 1) return false;
            const [midSel] = mid.selectorSet;
            return prev.selectorSet.has(midSel);
          });
        if (!isGroupedSpecialization) {
          failures.push(
            `[no-duplicate-selector] ${file}:${line} 选择器 "${sel}" 与第 ${prev.line} 行同作用域规则存在属性冲突 (${conflicts.join("; ")})`,
          );
        }
      }
      previous.push(record);
      historyByKey.set(key, previous);
    }
    scopeRules.push(record);
  });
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
        `[css-file-budget] 非定稿样式文件 "${file}"（仅允许 src/style.css 与 src/styles/ 下定稿的 11 个 CSS 文件）`,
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
    const lineCount = countLines(source);
    if (lineCount > CSS_FILE_SIZE_WARN_LINES) {
      process.stderr.write(
        `[warn:css-file-size] ${file} 为 ${lineCount} 行（超过 ${CSS_FILE_SIZE_WARN_LINES} 行拆分建议）\n`,
      );
    }
    failures.push(...inspectStylesheet(source, file));
  }

  if (failures.length > 0) {
    process.stderr.write(`${failures.join("\n")}\n`);
    process.exitCode = 1;
  }
}
