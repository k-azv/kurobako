/**
 * 前端架构边界门禁（基于 vite/oxc 真实 TypeScript/TSX AST 解析，零历史基线豁免）
 *
 * 强制守卫以下边界：
 * 1. no-barrel：禁止 src/ 下的 index.ts(x)/mts/cts barrel 文件
 * 2. no-cross-feature-import：平级 src/features/* 之间零跨目录导入（仅 src/App.tsx 与 src/features/workspace/Workspace.tsx 可做顶层单向装配）
 * 3. no-component-to-feature-import：src/components/ 严禁反向导入 src/features/
 * 4. mygo-only-in-api：禁止 src/api/ 之外直接导入或再导出 src/mygo.ts 或 mygo-runtime 的 call/event（仅保留桌面事件如 onFileDrop / FileDrop）
 * 5. resource-changed-restricted：禁止 src/api/ 之外直接访问或订阅原始 resourceChanged 事件
 * 6. async-queue-restricted：src/lib/asyncQueue.ts 仅允许 src/api/ 与 src/features/canvas/ 导入
 * 7. no-feature-export-class：禁止 src/features/ 导出 class
 * 8. no-feature-use-sync-external-store：禁止 src/features/ 直接导入或调用 useSyncExternalStore
 * 9. base-ui-only-in-ui：禁止 src/components/ui/ 之外导入或再导出 @base-ui/react
 * 10. no-unconstrained-tailwind：禁止 TSX 中使用未受约束的视觉 arbitrary 值、默认 Tailwind 物理色类、<11px 字号与内联裸色/裸圆角/裸阴影
 *
 * 门禁维护铁律：
 * 严禁通过新增白名单、豁免条目、基线列表或 ignore 绕过门禁报错
 * 日常功能开发遇到报错必须按提示调整业务模块边界、提炼共享组件至 src/components/shared/ 或纯工具至 src/lib/；
 * 仅在新增独立业务领域包或全新基础设施层且同步更新 CODING_STANDARDS.md 时才允许调整本脚本规则定义
 */
import fs from "node:fs";
import path from "node:path";
import { parseSync } from "vite";

const TOP_LEVEL_COMPOSITION_FILES = new Set(["src/features/workspace/Workspace.tsx"]);
const ALLOWED_MYGO_RUNTIME_IMPORTS = new Set(["onFileDrop", "FileDrop"]);
const TS_EXTENSION_PATTERN = /\.(?:ts|tsx|mts|cts)$/;
const MODULE_EXTENSION_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SUBSCRIPTION_CALLEE_NAMES = new Set(["on", "once", "off", "event", "addEventListener"]);

const DEFAULT_TAILWIND_COLOR_PATTERN =
  /^(?:bg|text|border(?:-[trblxyse])?|ring|inset-ring|outline|fill|stroke|from|via|to|divide(?:-[xy])?|accent|caret|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-\d+)?(?:\/(?:\d+|\[[^\]]+\]))?$/;
const DEFAULT_TAILWIND_BLUR_PATTERN = /^backdrop-blur(?:-(?:xs|sm|md|lg|xl|2xl|3xl))?$/;
const ARBITRARY_RADIUS_OR_SHADOW_OR_BLUR_PATTERN =
  /^(?:rounded(?:-(?:t|r|b|l|tl|tr|br|bl|s|e|ss|se|es|ee))?|shadow|drop-shadow|inset-shadow|text-shadow|backdrop-blur)-\[.+\]$/;
const ARBITRARY_COLOR_PREFIX_PATTERN =
  /^(?:bg|text|border(?:-[trblxyse])?|ring|inset-ring|outline|fill|stroke|from|via|to|divide(?:-[xy])?|accent|caret|decoration)-\[([^\]]+)\](?:\/(?:\d+|\[[^\]]+\]))?$/i;
const ARBITRARY_COLOR_VALUE_PATTERN =
  /^(?:#|rgb\(|rgba\(|hsl\(|hsla\(|oklch\(|oklab\(|color-mix\(|hwb\(|lab\(|lch\(|color:|0_|\d+px_\d+px)/i;
const ARBITRARY_FONT_SIZE_PATTERN = /^text-\[(?:length:)?([0-9.]+)(px|rem|em)\]$/i;

const RAW_COLOR_PATTERN =
  /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|color|hwb|lab|lch)\s*\(/i;
const INLINE_COLOR_PROPS = new Set([
  "color",
  "background",
  "backgroundColor",
  "border",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "outline",
  "outlineColor",
  "fill",
  "stroke",
  "caretColor",
  "accentColor",
]);
const INLINE_RADIUS_PROPS = new Set([
  "borderRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
]);
const INLINE_SHADOW_PROPS = new Set(["boxShadow", "textShadow"]);
const INLINE_BLUR_PROPS = new Set(["backdropFilter", "WebkitBackdropFilter"]);
const ALLOWED_CORNER_VAR_PATTERN = /^var\(--corner-(?:micro|xs|sm|md|lg|xl|2xl|pill)\)$/;
const ALLOWED_SHADOW_VAR_PATTERN = /var\(--(?:elevation|rim|focus|status)-/;
const ALLOWED_BLUR_VAR_PATTERN = /^blur\(var\(--blur-(?:subtle|scrim|panel)\)\)$/;
const ALLOWED_STATIC_RADIUS = new Set(["0", "0px", "50%", "inherit", "initial", "unset"]);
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

function walkTypeScriptFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const relativePath = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTypeScriptFiles(relativePath, output);
    } else if (entry.isFile() && TS_EXTENSION_PATTERN.test(entry.name)) {
      output.push(relativePath);
    }
  }
  return output;
}

function readStaticString(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? null;
  }
  return null;
}

function walkAst(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (typeof node.type === "string") {
    visit(node);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    if (value && typeof value === "object") {
      walkAst(value, visit);
    }
  }
}

function resolveSrcModule(file, specifier) {
  let candidate = null;
  if (specifier.startsWith("@/")) {
    candidate = `src/${specifier.slice(2)}`;
  } else if (specifier.startsWith(".")) {
    candidate = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  } else {
    return null;
  }
  const stripped = candidate.replace(MODULE_EXTENSION_PATTERN, "");
  return stripped.endsWith("/index") ? stripped.slice(0, -"/index".length) : stripped;
}

function featureOfPath(normalizedPath) {
  const match = normalizedPath.match(/^src\/features\/([^/]+)(?:\/|$)/);
  return match?.[1] ?? null;
}

function isBaseUiSpecifier(specifier) {
  return specifier === "@base-ui/react" || specifier.startsWith("@base-ui/react/");
}

function collectForbiddenMygoRuntimeImports(importNode, targetSet) {
  for (const spec of importNode.specifiers ?? []) {
    if (spec.type === "ImportNamespaceSpecifier") {
      targetSet.add("*");
      continue;
    }
    if (spec.type === "ImportDefaultSpecifier") {
      targetSet.add("default");
      continue;
    }
    if (spec.type !== "ImportSpecifier") continue;
    const importedName =
      spec.imported?.type === "Identifier" ? spec.imported.name : readStaticString(spec.imported);
    if (!importedName || !ALLOWED_MYGO_RUNTIME_IMPORTS.has(importedName)) {
      targetSet.add(importedName ?? "unknown");
    }
  }
}

function collectForbiddenMygoRuntimeExports(exportNode, targetSet) {
  for (const spec of exportNode.specifiers ?? []) {
    if (spec.type !== "ExportSpecifier") continue;
    const localName =
      spec.local?.type === "Identifier" ? spec.local.name : readStaticString(spec.local);
    if (!localName || !ALLOWED_MYGO_RUNTIME_IMPORTS.has(localName)) {
      targetSet.add(localName ?? "unknown");
    }
  }
}

function importsUseSyncExternalStore(importNode) {
  for (const spec of importNode.specifiers ?? []) {
    if (
      spec.type === "ImportSpecifier" &&
      spec.imported?.type === "Identifier" &&
      spec.imported.name === "useSyncExternalStore"
    ) {
      return true;
    }
  }
  return false;
}

function extractCalleeName(callee) {
  if (!callee || typeof callee !== "object") return null;
  if (callee.type === "Identifier") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.type === "Identifier"
  ) {
    return callee.property.name;
  }
  return null;
}

function isUseSyncExternalStoreCall(callee) {
  if (!callee || typeof callee !== "object") return false;
  if (callee.type === "Identifier") return callee.name === "useSyncExternalStore";
  if (callee.type !== "MemberExpression") return false;
  if (!callee.computed && callee.property?.type === "Identifier") {
    return callee.property.name === "useSyncExternalStore";
  }
  return callee.computed && readStaticString(callee.property) === "useSyncExternalStore";
}

function exportsDeclaredClass(program, declaredClassNames) {
  if (declaredClassNames.size === 0) return false;
  for (const stmt of program.body ?? []) {
    if (
      stmt.type === "ExportDefaultDeclaration" &&
      stmt.declaration?.type === "Identifier" &&
      declaredClassNames.has(stmt.declaration.name)
    ) {
      return true;
    }
    if (stmt.type !== "ExportNamedDeclaration" || stmt.source) continue;
    for (const spec of stmt.specifiers ?? []) {
      if (spec.local?.type === "Identifier" && declaredClassNames.has(spec.local.name)) {
        return true;
      }
    }
  }
  return false;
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

function toPxValue(rawNumber, unit) {
  const value = Number(rawNumber);
  if (!Number.isFinite(value)) return null;
  if (unit === "rem" || unit === "em") return value * 16;
  return value;
}

function isArbitraryVisualToken(baseToken) {
  if (DEFAULT_TAILWIND_BLUR_PATTERN.test(baseToken)) return true;
  if (ARBITRARY_RADIUS_OR_SHADOW_OR_BLUR_PATTERN.test(baseToken)) return true;
  const colorMatch = ARBITRARY_COLOR_PREFIX_PATTERN.exec(baseToken);
  if (!colorMatch) return false;
  const inner = colorMatch[1].trim();
  if (ARBITRARY_COLOR_VALUE_PATTERN.test(inner)) return true;
  return CSS_NAMED_COLORS.has(inner.toLowerCase());
}

function inspectTailwindClassString(rawText, file, seenTokens, failures) {
  for (const rawToken of rawText.split(/\s+/)) {
    if (!rawToken) continue;
    const baseToken = stripTailwindVariantPrefix(rawToken);
    if (!baseToken || seenTokens.has(rawToken)) continue;

    if (DEFAULT_TAILWIND_COLOR_PATTERN.test(baseToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-unconstrained-tailwind] 禁止使用默认 Tailwind 物理色类 "${rawToken}": ${file}（请改用 tokens.css 语义色类）`,
      );
      continue;
    }

    if (isArbitraryVisualToken(baseToken)) {
      seenTokens.add(rawToken);
      failures.push(
        `[no-unconstrained-tailwind] 禁止使用视觉 arbitrary 或默认模糊类 "${rawToken}": ${file}（请改用 @theme inline 闭集类或语义原语）`,
      );
      continue;
    }

    const fontMatch = ARBITRARY_FONT_SIZE_PATTERN.exec(baseToken);
    if (fontMatch) {
      const px = toPxValue(fontMatch[1], fontMatch[2].toLowerCase());
      if (px !== null && px < 11) {
        seenTokens.add(rawToken);
        failures.push(
          `[no-unconstrained-tailwind] 禁止 <11px 字号类 "${rawToken}": ${file}`,
        );
      }
    }
  }
}

function collectClassStringsFromExpr(node, out) {
  if (!node || typeof node !== "object") return;
  if (node.type === "Literal" && typeof node.value === "string") {
    out.push(node.value);
    return;
  }
  if (node.type === "TemplateLiteral") {
    for (const quasi of node.quasis ?? []) {
      const text = quasi?.value?.cooked ?? quasi?.value?.raw;
      if (typeof text === "string" && text) out.push(text);
    }
    for (const expr of node.expressions ?? []) {
      collectClassStringsFromExpr(expr, out);
    }
    return;
  }
  if (node.type === "JSXExpressionContainer") {
    collectClassStringsFromExpr(node.expression, out);
    return;
  }
  if (node.type === "ConditionalExpression") {
    collectClassStringsFromExpr(node.consequent, out);
    collectClassStringsFromExpr(node.alternate, out);
    return;
  }
  if (node.type === "LogicalExpression") {
    collectClassStringsFromExpr(node.left, out);
    collectClassStringsFromExpr(node.right, out);
    return;
  }
  if (node.type === "ArrayExpression") {
    for (const elem of node.elements ?? []) collectClassStringsFromExpr(elem, out);
    return;
  }
  if (node.type === "ObjectExpression") {
    for (const prop of node.properties ?? []) {
      if (prop.type !== "Property") continue;
      if (prop.key?.type === "Literal" && typeof prop.key.value === "string") {
        out.push(prop.key.value);
      } else if (prop.key?.type === "Identifier") {
        out.push(prop.key.name);
      }
    }
    return;
  }
  if (node.type === "CallExpression") {
    for (const arg of node.arguments ?? []) collectClassStringsFromExpr(arg, out);
  }
}

function hasNamedColorToken(rawValue) {
  const withoutFuncs = rawValue.replace(/var\([^)]*\)|url\([^)]*\)/gi, " ");
  for (const word of withoutFuncs.toLowerCase().split(/[^a-z-]+/)) {
    if (word && CSS_NAMED_COLORS.has(word)) return word;
  }
  return null;
}

function inspectInlineFontSize(valueNode, file, failures) {
  if (valueNode?.type === "Literal" && typeof valueNode.value === "number") {
    if (valueNode.value < 11) {
      failures.push(
        `[no-unconstrained-tailwind] 禁止内联 style fontSize < 11px (${valueNode.value}): ${file}`,
      );
    }
    return;
  }
  const strVal = readStaticString(valueNode);
  if (!strVal) return;
  const match = /^([0-9.]+)(px|rem|em)?$/i.exec(strVal.trim());
  if (!match) return;
  const px = toPxValue(match[1], (match[2] ?? "px").toLowerCase());
  if (px !== null && px < 11) {
    failures.push(
      `[no-unconstrained-tailwind] 禁止内联 style fontSize < 11px (${strVal}): ${file}`,
    );
  }
}

function inspectInlineRadius(keyName, valueNode, file, failures) {
  if (valueNode?.type === "Literal" && typeof valueNode.value === "number") {
    if (valueNode.value !== 0) {
      failures.push(
        `[no-unconstrained-tailwind] 禁止内联 style 未登记圆角 ${keyName}: ${valueNode.value} (${file})`,
      );
    }
    return;
  }
  const strVal = readStaticString(valueNode);
  if (!strVal) return;
  for (const tok of strVal.replace(/!important/g, "").trim().split(/[\s/]+/)) {
    if (tok && !ALLOWED_STATIC_RADIUS.has(tok) && !ALLOWED_CORNER_VAR_PATTERN.test(tok)) {
      failures.push(
        `[no-unconstrained-tailwind] 禁止内联 style 未登记圆角 ${keyName}: "${tok}" (${file})`,
      );
    }
  }
}

function collectStaticExprBranches(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "ConditionalExpression") {
    collectStaticExprBranches(node.consequent, out);
    collectStaticExprBranches(node.alternate, out);
    return out;
  }
  if (node.type === "LogicalExpression") {
    collectStaticExprBranches(node.left, out);
    collectStaticExprBranches(node.right, out);
    return out;
  }
  out.push(node);
  return out;
}

function inspectInlineStyleProp(keyName, valueNode, file, failures) {
  for (const branchNode of collectStaticExprBranches(valueNode)) {
    if (keyName === "fontSize") {
      inspectInlineFontSize(branchNode, file, failures);
      continue;
    }
    if (INLINE_RADIUS_PROPS.has(keyName)) {
      inspectInlineRadius(keyName, branchNode, file, failures);
      continue;
    }
    const strVal = readStaticString(branchNode);
    if (!strVal) continue;

    if (INLINE_SHADOW_PROPS.has(keyName)) {
      const trimmed = strVal.trim();
      if (trimmed === "none" || trimmed === "inherit") continue;
      if (
        RAW_COLOR_PATTERN.test(trimmed) ||
        hasNamedColorToken(trimmed) ||
        !ALLOWED_SHADOW_VAR_PATTERN.test(trimmed)
      ) {
        failures.push(
          `[no-unconstrained-tailwind] 禁止内联 style 裸阴影 ${keyName}: "${trimmed}" (${file})`,
        );
      }
      continue;
    }

    if (INLINE_BLUR_PROPS.has(keyName)) {
      const trimmed = strVal.trim();
      if (trimmed !== "none" && trimmed !== "inherit" && !ALLOWED_BLUR_VAR_PATTERN.test(trimmed)) {
        failures.push(
          `[no-unconstrained-tailwind] 禁止内联 style 裸模糊 ${keyName}: "${trimmed}" (${file})`,
        );
      }
      continue;
    }

    if (INLINE_COLOR_PROPS.has(keyName)) {
      const namedColor = hasNamedColorToken(strVal);
      if (RAW_COLOR_PATTERN.test(strVal) || namedColor) {
        failures.push(
          `[no-unconstrained-tailwind] 禁止内联 style 裸颜色 ${keyName}: "${strVal}" (${file})`,
        );
      }
    }
  }
}

function inspectInlineStyleObject(objExpr, file, failures) {
  for (const prop of objExpr.properties ?? []) {
    if (prop.type !== "Property" || prop.computed) continue;
    let keyName = null;
    if (prop.key?.type === "Identifier") keyName = prop.key.name;
    else if (prop.key?.type === "Literal" && typeof prop.key.value === "string") {
      keyName = prop.key.value;
    }
    if (keyName) {
      inspectInlineStyleProp(keyName, prop.value, file, failures);
    }
  }
}

export function inspectArchSource(source, rawFile) {
  const file = rawFile.replaceAll("\\", "/");
  const failures = [];

  if (/\/index\.(?:ts|tsx|mts|cts)$/.test(file)) {
    failures.push(
      `[no-barrel] 禁止 barrel 入口文件: ${file}（请直接导入具名模块，严禁添加白名单）`,
    );
  }

  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    failures.push(`[parse-error] 无法解析 TypeScript AST: ${file} (${first.message})`);
    return failures;
  }

  const program = parsed.program;
  const specifiers = [];
  const declaredClassNames = new Set();
  const isFeatureFile = file.startsWith("src/features/");
  const isComponentFile = file.startsWith("src/components/");
  const isUiPrimitiveFile = file.startsWith("src/components/ui/");
  const isApiOrMygo = file === "src/mygo.ts" || file.startsWith("src/api/");
  const isAsyncQueueAllowed =
    file === "src/lib/asyncQueue.ts" ||
    file.startsWith("src/api/") ||
    file.startsWith("src/features/canvas/");

  const recordSpecifier = (raw) => {
    if (typeof raw === "string" && raw) specifiers.push(raw);
  };

  let hasRawResourceChanged = false;
  let hasFeatureExportClass = false;
  let hasFeatureUseSyncExternalStore = false;
  const forbiddenMygoRuntimeImports = new Set();
  const forbiddenBaseUiSpecifiers = new Set();
  const seenTailwindTokens = new Set();

  walkAst(program, (node) => {
    switch (node.type) {
      case "ClassDeclaration":
        if (node.id?.type === "Identifier") declaredClassNames.add(node.id.name);
        return;

      case "ImportDeclaration": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        if (!isApiOrMygo && raw === "mygo-runtime") {
          collectForbiddenMygoRuntimeImports(node, forbiddenMygoRuntimeImports);
        }
        if (isFeatureFile && raw === "react" && importsUseSyncExternalStore(node)) {
          hasFeatureUseSyncExternalStore = true;
        }
        return;
      }

      case "ExportNamedDeclaration": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        if (!isApiOrMygo && raw === "mygo-runtime") {
          collectForbiddenMygoRuntimeExports(node, forbiddenMygoRuntimeImports);
        }
        if (isFeatureFile && node.declaration?.type === "ClassDeclaration") {
          hasFeatureExportClass = true;
        }
        return;
      }

      case "ExportDefaultDeclaration":
        if (
          isFeatureFile &&
          (node.declaration?.type === "ClassDeclaration" ||
            node.declaration?.type === "ClassExpression")
        ) {
          hasFeatureExportClass = true;
        }
        return;

      case "ExportAllDeclaration": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        if (!isApiOrMygo && raw === "mygo-runtime") {
          forbiddenMygoRuntimeImports.add("*");
        }
        return;
      }

      case "ImportExpression": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        if (!isApiOrMygo && raw === "mygo-runtime") {
          forbiddenMygoRuntimeImports.add("import()");
        }
        return;
      }

      case "TSImportEqualsDeclaration": {
        if (node.moduleReference?.type === "TSExternalModuleReference") {
          const raw = readStaticString(node.moduleReference.expression);
          recordSpecifier(raw);
          if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
            forbiddenBaseUiSpecifiers.add(raw);
          }
          if (!isApiOrMygo && raw === "mygo-runtime") {
            forbiddenMygoRuntimeImports.add("require()");
          }
        }
        return;
      }

      case "TSImportType": {
        const raw =
          readStaticString(node.argument?.literal ?? node.argument) ?? readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        return;
      }

      case "MemberExpression": {
        if (isApiOrMygo) return;
        const isDotAccess =
          !node.computed &&
          node.property?.type === "Identifier" &&
          node.property.name === "resourceChanged";
        const isComputedAccess =
          node.computed && readStaticString(node.property) === "resourceChanged";
        if (isDotAccess || isComputedAccess) {
          hasRawResourceChanged = true;
        }
        return;
      }

      case "VariableDeclarator": {
        if (node.init) {
          const strings = [];
          collectClassStringsFromExpr(node.init, strings);
          for (const str of strings) {
            inspectTailwindClassString(str, file, seenTailwindTokens, failures);
          }
        }
        return;
      }

      case "Property": {
        if (node.value) {
          const strings = [];
          collectClassStringsFromExpr(node.value, strings);
          for (const str of strings) {
            inspectTailwindClassString(str, file, seenTailwindTokens, failures);
          }
        }
        return;
      }

      case "JSXAttribute": {
        if (node.name?.type !== "JSXIdentifier") return;
        if (node.name.name === "className") {
          const strings = [];
          collectClassStringsFromExpr(node.value, strings);
          for (const str of strings) {
            inspectTailwindClassString(str, file, seenTailwindTokens, failures);
          }
          return;
        }
        if (
          node.name.name === "style" &&
          node.value?.type === "JSXExpressionContainer" &&
          node.value.expression?.type === "ObjectExpression"
        ) {
          inspectInlineStyleObject(node.value.expression, file, failures);
        }
        return;
      }

      case "CallExpression": {
        if (isFeatureFile && isUseSyncExternalStoreCall(node.callee)) {
          hasFeatureUseSyncExternalStore = true;
        }
        const calleeName = extractCalleeName(node.callee);
        if (calleeName === "cn" || calleeName === "clsx") {
          const strings = [];
          for (const arg of node.arguments ?? []) {
            collectClassStringsFromExpr(arg, strings);
          }
          for (const str of strings) {
            inspectTailwindClassString(str, file, seenTailwindTokens, failures);
          }
        }
        if (isApiOrMygo || !Array.isArray(node.arguments) || node.arguments.length === 0) return;
        if (readStaticString(node.arguments[0]) !== "resourceChanged") return;
        if (calleeName && SUBSCRIPTION_CALLEE_NAMES.has(calleeName)) {
          hasRawResourceChanged = true;
        }
        return;
      }

      default:
        return;
    }
  });

  if (isFeatureFile && !hasFeatureExportClass && exportsDeclaredClass(program, declaredClassNames)) {
    hasFeatureExportClass = true;
  }

  const selfFeature = featureOfPath(file);
  const reportedCrossTargets = new Set();
  const reportedComponentTargets = new Set();
  let reportedMygo = false;
  let reportedAsyncQueue = false;

  for (const raw of specifiers) {
    const resolved = resolveSrcModule(file, raw);
    if (!resolved) continue;

    if (!isApiOrMygo && resolved === "src/mygo" && !reportedMygo) {
      reportedMygo = true;
      failures.push(
        `[mygo-only-in-api] 禁止在 src/api/ 之外直接导入 src/mygo.ts: ${file} -> ${raw}（请统一经 src/api/client.ts 或 src/api/events.ts 进出）`,
      );
    }

    if (!isAsyncQueueAllowed && resolved === "src/lib/asyncQueue" && !reportedAsyncQueue) {
      reportedAsyncQueue = true;
      failures.push(
        `[async-queue-restricted] src/lib/asyncQueue.ts 仅允许 src/api/ 与 src/features/canvas/ 导入: ${file} -> ${raw}（请改用 src/api/useEntityWriter.ts 或 TanStack Query）`,
      );
    }

    const targetFeature = featureOfPath(resolved);
    if (
      selfFeature &&
      targetFeature &&
      targetFeature !== selfFeature &&
      !TOP_LEVEL_COMPOSITION_FILES.has(file) &&
      !reportedCrossTargets.has(resolved)
    ) {
      reportedCrossTargets.add(resolved);
      failures.push(
        `[no-cross-feature-import] 禁止平级 feature 跨目录导入: ${file} -> ${resolved}（请将共享 UI/上下文提炼至 src/components/shared/、纯工具提炼至 src/lib/，或由 src/App.tsx / src/features/workspace/Workspace.tsx 单向装配）`,
      );
    }

    if (isComponentFile && targetFeature && !reportedComponentTargets.has(resolved)) {
      reportedComponentTargets.add(resolved);
      failures.push(
        `[no-component-to-feature-import] 共享组件禁止反向导入 features/: ${file} -> ${resolved}（请下沉共享依赖至 src/components/shared/ 或 src/lib/）`,
      );
    }
  }

  if (forbiddenBaseUiSpecifiers.size > 0) {
    failures.push(
      `[base-ui-only-in-ui] 禁止在 src/components/ui/ 之外导入或再导出 @base-ui/react (${Array.from(forbiddenBaseUiSpecifiers).sort().join(", ")}): ${file}（请经 src/components/ui/ 封装原语导入）`,
    );
  }

  if (forbiddenMygoRuntimeImports.size > 0) {
    failures.push(
      `[mygo-only-in-api] 禁止在 src/api/ 之外导入 mygo-runtime 底层通信符号 (${Array.from(forbiddenMygoRuntimeImports).sort().join(", ")}): ${file}（仅保留 onFileDrop/FileDrop 等桌面事件；业务 IPC 统一经 src/api/client.ts）`,
    );
  }

  if (hasRawResourceChanged) {
    failures.push(
      `[resource-changed-restricted] 禁止在 src/api/ 之外直接订阅或访问原始 resourceChanged: ${file}（请经 src/api/events.ts 的 subscribeResourceChanges 或 src/api/queries.ts 接入）`,
    );
  }

  if (hasFeatureExportClass) {
    failures.push(
      `[no-feature-export-class] 禁止在 src/features/ 下导出 class: ${file}（请收敛为普通模块函数、工厂函数或 Zustand store）`,
    );
  }

  if (hasFeatureUseSyncExternalStore) {
    failures.push(
      `[no-feature-use-sync-external-store] 禁止在 src/features/ 下直接导入或调用 useSyncExternalStore: ${file}（请改用 Zustand useStore 或 TanStack Query）`,
    );
  }

  return failures;
}

if (import.meta.main) {
  const sourceFiles = walkTypeScriptFiles("src").sort();
  const failures = [];

  for (const file of sourceFiles) {
    const source = fs.readFileSync(file, "utf8");
    failures.push(...inspectArchSource(source, file));
  }

  if (failures.length > 0) {
    process.stderr.write(`${failures.join("\n")}\n\n`);
    process.stderr.write(
      "架构门禁未通过：严禁通过新增白名单、豁免条目或 ignore 绕过报错；请按上述指引调整业务代码边界后重跑 bun run check:arch\n",
    );
    process.exit(1);
  }
}
