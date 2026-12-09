/**
 * 设计系统 CSS AST 门禁（基于 postcss 解析，零白名单）
 *
 * 强制守卫 7 项样式约束：
 * 1. no-raw-color：禁止裸 #hex / rgb / hsl / oklch / oklab 与命名色（tokens.css 除外）
 * 2. no-raw-radius：border-radius 仅允许 0 / 0px / 50% / inherit / var(--corner-*)
 * 3. no-raw-shadow：box-shadow 仅允许 none / inherit / var(--elevation-*) / var(--rim-*) / var(--focus-*) / var(--status-*) 组合（无裸色值）
 * 4. no-raw-blur：backdrop-filter / -webkit-backdrop-filter 仅允许 none / blur(var(--blur-*))
 * 5. no-sub-11px-font：font-size 不得小于 11px
 * 6. no-base-ui-data-in-feature-css：除 ui-primitives.css 外，选择器与声明禁止引用 Base UI 私有属性与变量
 * 7. css-file-budget：全仓校验时，src/styles/ 下仅允许定稿的 9 个 CSS 文件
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

const BASE_UI_DATA_SELECTOR_PATTERN =
  /\[data-(?:popup-open|starting-style|ending-style|highlighted|selected|checked|dragging|active|disabled|panel-open|open|closed|side|align|nested)\b/;
const BASE_UI_CSS_VARS = ["--transform-origin", "--anchor-width", "--available-height"];

const RAW_COLOR_FUNCTION_OR_HEX_PATTERN =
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
const VAR_REFERENCE_PATTERN = /var\(\s*(--[a-z0-9-]+)\s*(?:,[^)]*)?\)/gi;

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

function findNamedColorOutsideVars(value) {
  const cleaned = stripUrlAndVarNames(value).toLowerCase();
  for (const word of cleaned.split(/[^a-z-]+/)) {
    if (word && CSS_NAMED_COLORS.has(word)) return word;
  }
  return null;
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
  const prop = decl.prop.toLowerCase();
  if (SKIP_RAW_COLOR_PROPS.has(prop)) return;
  const cleanedForHex = decl.value.replace(/url\([^)]*\)/gi, " ");
  const hexOrFunc = RAW_COLOR_FUNCTION_OR_HEX_PATTERN.exec(cleanedForHex);
  if (hexOrFunc) {
    failures.push(`[no-raw-color] ${file}:${line} 禁止裸颜色值 "${hexOrFunc[0]}" (${decl.prop})`);
    return;
  }
  if (NAMED_COLOR_PROPS.has(prop) || prop.startsWith("--")) {
    const named = findNamedColorOutsideVars(decl.value);
    if (named) {
      failures.push(`[no-raw-color] ${file}:${line} 禁止命名色 "${named}" (${decl.prop})`);
    }
  }
}

function checkRawRadiusDecl(decl, file, line, failures) {
  const prop = decl.prop.toLowerCase();
  if (!RADIUS_PROPS.has(prop)) return;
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
  const normalized = decl.value.replace(/!important/gi, "").trim();
  if (
    normalized === "none" ||
    normalized === "inherit" ||
    normalized === "initial" ||
    normalized === "unset"
  ) {
    return;
  }
  if (RAW_COLOR_FUNCTION_OR_HEX_PATTERN.test(normalized) || findNamedColorOutsideVars(normalized)) {
    failures.push(`[no-raw-shadow] ${file}:${line} ${decl.prop} 禁止出现裸颜色值`);
    return;
  }
  const refs = Array.from(normalized.matchAll(VAR_REFERENCE_PATTERN)).map((match) => match[1]);
  if (refs.length === 0 || !ALLOWED_SHADOW_VAR_PATTERN.test(normalized)) {
    failures.push(
      `[no-raw-shadow] ${file}:${line} ${decl.prop} 必须使用 var(--elevation-*) / var(--rim-*) / var(--focus-*) / var(--status-*)`,
    );
    return;
  }
  const hasUnpermittedVar = refs.some(
    (name) =>
      !name.startsWith("--elevation-") &&
      !name.startsWith("--rim-") &&
      !name.startsWith("--focus-") &&
      !name.startsWith("--status-"),
  );
  if (hasUnpermittedVar) {
    failures.push(
      `[no-raw-shadow] ${file}:${line} ${decl.prop} 仅允许引用 --elevation-*/--rim-*/--focus-*/--status-*`,
    );
  }
}

function checkRawBlurDecl(decl, file, line, failures) {
  const prop = decl.prop.toLowerCase();
  if (prop !== "backdrop-filter" && prop !== "-webkit-backdrop-filter") return;
  const normalized = decl.value.replace(/!important/gi, "").trim();
  if (
    normalized === "none" ||
    normalized === "inherit" ||
    normalized === "initial" ||
    normalized === "unset"
  ) {
    return;
  }
  if (!ALLOWED_BLUR_VALUE_PATTERN.test(normalized)) {
    failures.push(
      `[no-raw-blur] ${file}:${line} ${decl.prop} 仅允许 none 或 blur(var(--blur-*))`,
    );
  }
}

function checkSub11pxFontDecl(decl, file, line, failures) {
  if (decl.prop.toLowerCase() !== "font-size") return;
  const normalized = decl.value.replace(/!important/gi, "").trim();
  const match = FONT_SIZE_VALUE_PATTERN.exec(normalized);
  if (!match) return;
  const numeric = Number(match[1]);
  const unit = match[2].toLowerCase();
  const pxValue = unit === "rem" || unit === "em" ? numeric * 16 : numeric;
  if (Number.isFinite(pxValue) && pxValue < 11) {
    failures.push(`[no-sub-11px-font] ${file}:${line} font-size "${normalized}" 小于 11px`);
  }
}

function checkTokensThemeConstraints(decl, file, line, failures) {
  if (!isInsideThemeAtRule(decl)) return;
  if (decl.prop.endsWith("-*")) return;

  if (decl.prop.startsWith("--color-")) {
    const cleaned = decl.value.replace(/var\([^)]*\)/gi, " ").trim();
    const named = findNamedColorOutsideVars(decl.value);
    if (RAW_COLOR_FUNCTION_OR_HEX_PATTERN.test(cleaned) || named) {
      failures.push(
        `[no-raw-color] ${file}:${line} @theme inline 中的 ${decl.prop} 不得写死物理色`,
      );
    }
  }

  for (const match of decl.value.matchAll(VAR_REFERENCE_PATTERN)) {
    if (match[1] === decl.prop) {
      failures.push(
        `[theme-self-ref] ${file}:${line} @theme inline 中的 ${decl.prop} 禁止自引用`,
      );
    }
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
    root.walk((node) => {
      if (node.type === "comment") return;
      if (node.type === "atrule" && node.name === "import") return;
      const line = node.source?.start?.line ?? 1;
      failures.push(`[style-entry-import-only] ${file}:${line} src/style.css 仅允许 @import`);
    });
    return failures;
  }

  root.walkRules((rule) => {
    if (isTokensFile || isPrimitivesFile) return;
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

  root.walkDecls((decl) => {
    const line = decl.source?.start?.line ?? 1;

    if (isTokensFile && isTokenDefinitionDecl(decl)) {
      checkTokensThemeConstraints(decl, file, line, failures);
      return;
    }

    checkRawColorDecl(decl, file, line, failures);
    checkRawRadiusDecl(decl, file, line, failures);
    checkRawShadowDecl(decl, file, line, failures);
    checkRawBlurDecl(decl, file, line, failures);
    checkSub11pxFontDecl(decl, file, line, failures);

    if (!isTokensFile && !isPrimitivesFile) {
      checkBaseUiLeakInDecl(decl, file, line, failures);
    }
  });

  return failures;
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
