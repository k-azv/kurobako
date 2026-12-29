/**
 * 前端架构边界门禁（基于 vite/oxc 真实 TypeScript/TSX AST 解析，零历史基线豁免）
 *
 * 强制守卫以下边界：
 * 1. no-barrel：禁止 src/ 下的 index.ts(x)/mts/cts barrel 文件
 * 2. no-cross-feature-import：平级 src/features/* 之间零跨目录导入（仅 src/App.tsx 与 src/features/workspace/Workspace.tsx 可做顶层单向装配）
 * 3. no-component-to-feature-import：src/components/ 严禁反向导入 src/features/
 * 4. mygo-only-in-api：禁止 src/api/ 之外直接导入或再导出 src/mygo.ts 或 mygo-runtime 的 call/event（仅保留桌面事件如 onFileDrop / FileDrop；src/lib/i18n.ts 仅允许语言符号 isMyGo/locale/direction/onLocaleChange）
 * 5. resource-changed-restricted / text-stream-restricted / task-progress-restricted：禁止 src/api/ 之外直接访问或订阅原始 resourceChanged、textStream 与 taskProgress 事件
 * 6. async-queue-restricted：src/lib/asyncQueue.ts 仅允许 src/api/ 与 src/features/canvas/ 导入
 * 7. no-feature-export-class：禁止 src/features/ 导出 class
 * 8. no-feature-use-sync-external-store：禁止 src/features/ 直接导入或调用 useSyncExternalStore
 * 9. base-ui-only-in-ui：禁止 src/components/ui/ 之外导入或再导出 @base-ui/react 或在 TSX 类名变体中引用 Base UI 私有数据属性
 * 10. no-unconstrained-tailwind：禁止 TSX 中使用未受约束的视觉 arbitrary 值、任意视觉属性、默认 Tailwind 物理色类、<11px 字号与内联裸色/裸圆角/裸阴影
 * 11. src-root-budget：src/ 根目录仅保留 src/main.tsx、src/App.tsx、src/mygo.ts 与生成模块 src/locales.ts
 * 12. no-ui-emoji：禁止 JSX 文本、字符串与模板字面量中出现 emoji，统一使用 src/components/ui/icons.tsx 图标
 * 13. locales-boundary：禁止 src/lib/i18n.ts 之外以运行时值导入或再导出 src/locales.ts
 * 14. invalid-media-focus：data-media-focus / data-media-focus-within 静态字面量仅允许 outer / inset / inset-overlay
 * 15. no-ui-primitive-internal-class：禁止 src/features/ 直接在 className 中引用 UI 原语内部控件类（ui-combobox-* / ui-tabs-* / ui-slider-* / ui-popover-* / ui-switch-* / ui-checkbox-*）
 * 16. editor-no-direct-dialog：src/features/*-editor/ 禁止导入或再导出 src/components/ui/dialog
 * 17. no-handwritten-composite-role：src/features/ 禁止 JSX 静态 role="tablist" 或 role="radiogroup"
 * 18. no-hardcoded-shortcut-copy：src/ 下 .tsx 的 title / aria-label / label 禁止硬编码括号组合键或命名快捷键
 * 19. no-local-timecode-formatter：除 src/lib/formatters.ts 外禁止自造含毫秒/秒/分换算与 ":"/padStart 的时间码格式化函数
 *
 * 门禁维护铁律：
 * 严禁通过新增白名单、豁免条目、基线列表或 ignore 绕过门禁报错
 * 日常功能开发遇到报错必须按提示调整业务模块边界、提炼共享组件至 src/components/shared/ 或纯工具至 src/lib/；
 * 仅在新增独立业务领域包、引入新的基础设施层或调整仓库级工具链契约且同步更新 CODING_STANDARDS.md 时才允许调整本脚本规则定义
 */
import fs from "node:fs";
import path from "node:path";
import { parseSync } from "vite";
import {
  findBlurViolation,
  findColorViolation,
  findRadiusViolation,
  findShadowViolation,
  findSub11pxFontSize,
  inspectTailwindClassString,
} from "./check-style-gates.mjs";

const TOP_LEVEL_COMPOSITION_FILES = new Set(["src/features/workspace/Workspace.tsx"]);
const ALLOWED_MYGO_RUNTIME_IMPORTS = new Set(["onFileDrop", "FileDrop"]);
const ALLOWED_I18N_MYGO_RUNTIME_IMPORTS = new Set([
  "isMyGo",
  "locale",
  "direction",
  "onLocaleChange",
]);
const SRC_ROOT_ALLOWED_FILES = new Set([
  "src/main.tsx",
  "src/App.tsx",
  "src/mygo.ts",
  "src/locales.ts",
]);
const I18N_MODULE_FILE = "src/lib/i18n.ts";
const LOCALES_MODULE_PATHS = new Set(["src/locales"]);
const SRC_ROOT_FILE_PATTERN = /^src\/[^/]+\.(?:ts|tsx|mts|cts)$/;
const EMOJI_PATTERN = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)/u;
const TS_EXTENSION_PATTERN = /\.(?:ts|tsx|mts|cts)$/;
const MODULE_EXTENSION_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SUBSCRIPTION_CALLEE_NAMES = new Set(["on", "once", "off", "event", "addEventListener"]);
const RAW_MYGO_EVENT_NAMES = new Set(["resourceChanged", "textStream", "taskProgress"]);
const CLASS_NAME_ENTRY_PATTERN = /^(?:className|.*ClassName)$/;
const CLASS_COMBINER_NAMES = new Set(["cn", "clsx"]);
const MEDIA_FOCUS_ATTR_NAMES = new Set(["data-media-focus", "data-media-focus-within"]);
const ALLOWED_MEDIA_FOCUS_VALUES = new Set(["outer", "inset", "inset-overlay"]);
const UI_PRIMITIVE_INTERNAL_CLASS_PATTERN =
  /^ui-(?:combobox|tabs|slider|popover|switch|checkbox)(?:-|$)/;
const EDITOR_FEATURE_FILE_PATTERN = /^src\/features\/[^/]+-editor\//;
const FORBIDDEN_COMPOSITE_ROLES = new Set(["tablist", "radiogroup"]);
const SHORTCUT_HINT_ATTR_NAMES = new Set(["title", "aria-label", "label"]);
const SHORTCUT_HINT_PATTERN =
  /[（(]\s*(?:(?:ctrl|cmd|command|alt|option|shift|meta)(?:\s*\/\s*(?:ctrl|cmd|command|alt|option|shift|meta))?\s*\+\s*[^）)]+|[⌘⌥⇧]\s*[^）)]*|(?:space|home|end|delete|backspace|enter|escape|esc|tab|f(?:[1-9]|1[0-2])))\s*[）)]/i;
const LOCAL_TIMECODE_NAME_PATTERN = /timecode|timestamp|time_?label/i;
const TIME_CONVERSION_DIVISORS = new Set([60, 100, 600, 1000, 3600, 36000, 60000, 3600000]);
const BASE60_DIVISORS = new Set([60, 3600, 60000, 3600000]);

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
  "borderStartStartRadius",
  "borderStartEndRadius",
  "borderEndStartRadius",
  "borderEndEndRadius",
]);
const INLINE_SHADOW_PROPS = new Set(["boxShadow", "textShadow"]);
const INLINE_BLUR_PROPS = new Set(["backdropFilter", "WebkitBackdropFilter"]);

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

function readUiText(node) {
  if (node.type === "JSXText") return node.value;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateElement") return node.value?.cooked ?? node.value?.raw ?? null;
  return null;
}

function findUiEmoji(program) {
  let found = null;
  walkAst(program, (node) => {
    if (found) return;
    const text = readUiText(node);
    if (typeof text !== "string") return;
    const match = EMOJI_PATTERN.exec(text);
    if (match) found = match[0];
  });
  return found;
}

function unwrapTsNode(node) {
  let current = node;
  while (
    current &&
    typeof current === "object" &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ChainExpression" ||
      current.type === "TSTypeAssertion")
  ) {
    current = current.expression;
  }
  return current;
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

function allowedMygoRuntimeSymbols(file) {
  return file === I18N_MODULE_FILE ? ALLOWED_I18N_MYGO_RUNTIME_IMPORTS : ALLOWED_MYGO_RUNTIME_IMPORTS;
}

function collectForbiddenMygoRuntimeImports(importNode, allowedSymbols, targetSet) {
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
    if (!importedName || !allowedSymbols.has(importedName)) {
      targetSet.add(importedName ?? "unknown");
    }
  }
}

function collectForbiddenMygoRuntimeExports(exportNode, allowedSymbols, targetSet) {
  for (const spec of exportNode.specifiers ?? []) {
    if (spec.type !== "ExportSpecifier") continue;
    const localName =
      spec.local?.type === "Identifier" ? spec.local.name : readStaticString(spec.local);
    if (!localName || !allowedSymbols.has(localName)) {
      targetSet.add(localName ?? "unknown");
    }
  }
}

function isTypeOnlySpecifier(spec) {
  return spec?.importKind === "type" || spec?.importKind === "typeof" || spec?.exportKind === "type";
}

function hasRuntimeImportValue(importNode) {
  if (importNode.importKind === "type" || importNode.importKind === "typeof") return false;
  const specifiers = importNode.specifiers ?? [];
  if (specifiers.length === 0) return true;
  return specifiers.some((spec) => !isTypeOnlySpecifier(spec));
}

function hasRuntimeExportValue(exportNode) {
  if (exportNode.exportKind === "type") return false;
  const specifiers = exportNode.specifiers ?? [];
  if (specifiers.length === 0) return true;
  return specifiers.some((spec) => !isTypeOnlySpecifier(spec));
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

function pushBinding(map, name, node) {
  let list = map.get(name);
  if (!list) {
    list = [];
    map.set(name, list);
  }
  list.push(node);
}

function collectReturnExpressions(fnNode, out = []) {
  if (!fnNode?.body) return out;
  if (fnNode.body.type !== "BlockStatement") {
    out.push(fnNode.body);
    return out;
  }
  const visitStmt = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visitStmt(item);
      return;
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ClassDeclaration"
    ) {
      return;
    }
    if (node.type === "ReturnStatement") {
      if (node.argument) out.push(node.argument);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      if (value && typeof value === "object") visitStmt(value);
    }
  };
  visitStmt(fnNode.body.body);
  return out;
}

function resolveBindingTargets(expr, varBindings, seen = new Set()) {
  const unwrapped = unwrapTsNode(expr);
  if (!unwrapped) return [];
  if (unwrapped.type !== "Identifier") return [unwrapped];
  if (seen.has(unwrapped.name)) return [];
  seen.add(unwrapped.name);
  const bound = varBindings.get(unwrapped.name);
  if (!bound) return [];
  const results = [];
  for (const item of bound) {
    results.push(...resolveBindingTargets(item, varBindings, seen));
  }
  seen.delete(unwrapped.name);
  return results;
}

function getPropertyKeyName(prop) {
  if (!prop || prop.type !== "Property") return null;
  if (!prop.computed && prop.key?.type === "Identifier") return prop.key.name;
  return readStaticString(prop.key);
}

function getStaticMemberKey(memberExpr) {
  if (!memberExpr.computed && memberExpr.property?.type === "Identifier") {
    return memberExpr.property.name;
  }
  if (memberExpr.computed) {
    return readStaticString(memberExpr.property);
  }
  return null;
}

function collectMemberTargetNodes(memberExpr, varBindings) {
  const targets = resolveBindingTargets(memberExpr.object, varBindings);
  const memberKey = getStaticMemberKey(memberExpr);
  const out = [];
  for (const target of targets) {
    if (target.type === "ObjectExpression" && memberKey !== null) {
      const matched = (target.properties ?? []).filter(
        (prop) => prop.type === "Property" && getPropertyKeyName(prop) === memberKey,
      );
      if (matched.length > 0) {
        for (const prop of matched) out.push(prop.value);
        continue;
      }
    }
    if (
      target.type === "ArrayExpression" &&
      memberExpr.computed &&
      memberExpr.property?.type === "Literal" &&
      typeof memberExpr.property.value === "number"
    ) {
      const elem = target.elements?.[memberExpr.property.value];
      if (elem) out.push(elem);
      continue;
    }
    out.push(target);
  }
  return out;
}

function collectClassStringsFromExpr(rawNode, ctx, asObjectKeys = false) {
  const node = unwrapTsNode(rawNode);
  if (!node || typeof node !== "object") return;

  const visitSet = asObjectKeys ? ctx.visitedObjKeys : ctx.visitedExpr;
  if (visitSet.has(node)) return;
  visitSet.add(node);

  if (node.type === "Literal" && typeof node.value === "string") {
    ctx.out.push(node.value);
    return;
  }
  if (node.type === "TemplateLiteral") {
    for (const quasi of node.quasis ?? []) {
      const text = quasi?.value?.cooked ?? quasi?.value?.raw;
      if (typeof text === "string" && text) ctx.out.push(text);
    }
    for (const expr of node.expressions ?? []) {
      collectClassStringsFromExpr(expr, ctx, false);
    }
    return;
  }
  if (node.type === "JSXExpressionContainer") {
    collectClassStringsFromExpr(node.expression, ctx, false);
    return;
  }
  if (node.type === "ConditionalExpression") {
    collectClassStringsFromExpr(node.consequent, ctx, asObjectKeys);
    collectClassStringsFromExpr(node.alternate, ctx, asObjectKeys);
    return;
  }
  if (node.type === "LogicalExpression") {
    collectClassStringsFromExpr(node.left, ctx, asObjectKeys);
    collectClassStringsFromExpr(node.right, ctx, asObjectKeys);
    return;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    collectClassStringsFromExpr(node.left, ctx, false);
    collectClassStringsFromExpr(node.right, ctx, false);
    return;
  }
  if (node.type === "ArrayExpression") {
    for (const elem of node.elements ?? []) {
      collectClassStringsFromExpr(elem, ctx, asObjectKeys);
    }
    return;
  }
  if (node.type === "SpreadElement") {
    collectClassStringsFromExpr(node.argument, ctx, asObjectKeys);
    return;
  }
  if (node.type === "ObjectExpression") {
    collectObjectClassStrings(node, ctx, asObjectKeys);
    return;
  }
  if (node.type === "MemberExpression") {
    for (const target of collectMemberTargetNodes(node, ctx.varBindings)) {
      collectClassStringsFromExpr(target, ctx, false);
    }
    return;
  }
  if (node.type === "Identifier") {
    for (const boundNode of ctx.varBindings.get(node.name) ?? []) {
      collectClassStringsFromExpr(boundNode, ctx, asObjectKeys);
    }
    return;
  }
  if (node.type === "CallExpression") {
    collectCallClassStrings(node, ctx);
  }
}

function collectObjectClassStrings(objNode, ctx, asObjectKeys) {
  for (const prop of objNode.properties ?? []) {
    if (prop.type === "SpreadElement") {
      collectClassStringsFromExpr(prop.argument, ctx, asObjectKeys);
      continue;
    }
    if (prop.type !== "Property") continue;
    if (asObjectKeys) {
      const keyName = getPropertyKeyName(prop);
      if (keyName) ctx.out.push(keyName);
      else if (prop.computed) collectClassStringsFromExpr(prop.key, ctx, false);
    } else {
      collectClassStringsFromExpr(prop.value, ctx, false);
    }
  }
}

function collectCallClassStrings(callNode, ctx) {
  const callee = unwrapTsNode(callNode.callee);
  const isCombiner =
    callee?.type === "Identifier" && CLASS_COMBINER_NAMES.has(callee.name);
  if (callee?.type === "MemberExpression") {
    collectClassStringsFromExpr(callee.object, ctx, false);
  }
  for (const arg of callNode.arguments ?? []) {
    collectClassStringsFromExpr(arg, ctx, isCombiner);
  }
  if (callee?.type === "Identifier") {
    for (const fnNode of ctx.fnBindings.get(callee.name) ?? []) {
      for (const retExpr of collectReturnExpressions(fnNode)) {
        collectClassStringsFromExpr(retExpr, ctx, false);
      }
    }
  }
}

function toInlineFontPx(rawNumber, unit) {
  const value = Number(rawNumber);
  if (!Number.isFinite(value)) return null;
  if (unit === "rem" || unit === "em") return value * 16;
  return value;
}

function inspectInlineFontSize(keyName, valueNode, file, failures) {
  if (keyName === "fontSize" && valueNode?.type === "Literal" && typeof valueNode.value === "number") {
    if (valueNode.value < 11) {
      failures.push(
        `[no-unconstrained-tailwind] 禁止内联 style fontSize < 11px (${valueNode.value}): ${file}`,
      );
    }
    return;
  }
  const strVal = readStaticString(valueNode);
  if (!strVal) return;
  if (keyName === "font") {
    const badFont = findSub11pxFontSize("font", strVal);
    if (badFont) {
      failures.push(
        `[no-unconstrained-tailwind] 禁止内联 style font < 11px (${badFont}): ${file}`,
      );
    }
    return;
  }
  const match = /^([0-9.]+)(px|rem|em)?$/i.exec(strVal.trim());
  if (!match) return;
  const px = toInlineFontPx(match[1], (match[2] ?? "px").toLowerCase());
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
  const badToken = findRadiusViolation(strVal);
  if (badToken) {
    failures.push(
      `[no-unconstrained-tailwind] 禁止内联 style 未登记圆角 ${keyName}: "${badToken}" (${file})`,
    );
  }
}

function collectStaticValueBranches(rawNode, varBindings, out = [], visited = new Set()) {
  const node = unwrapTsNode(rawNode);
  if (!node || typeof node !== "object" || visited.has(node)) return out;
  visited.add(node);

  if (node.type === "ConditionalExpression") {
    collectStaticValueBranches(node.consequent, varBindings, out, visited);
    collectStaticValueBranches(node.alternate, varBindings, out, visited);
    return out;
  }
  if (node.type === "LogicalExpression") {
    collectStaticValueBranches(node.left, varBindings, out, visited);
    collectStaticValueBranches(node.right, varBindings, out, visited);
    return out;
  }
  if (node.type === "Identifier") {
    for (const boundNode of varBindings.get(node.name) ?? []) {
      collectStaticValueBranches(boundNode, varBindings, out, visited);
    }
    return out;
  }
  out.push(node);
  return out;
}

function inspectInlineStyleProp(keyName, valueNode, ctx) {
  const { file, failures, varBindings } = ctx;
  for (const branchNode of collectStaticValueBranches(valueNode, varBindings)) {
    if (keyName === "fontSize" || keyName === "font") {
      inspectInlineFontSize(keyName, branchNode, file, failures);
      continue;
    }
    if (INLINE_RADIUS_PROPS.has(keyName)) {
      inspectInlineRadius(keyName, branchNode, file, failures);
      continue;
    }
    const strVal = readStaticString(branchNode);
    if (!strVal) continue;

    if (INLINE_SHADOW_PROPS.has(keyName)) {
      const shadowErr = findShadowViolation(strVal);
      if (shadowErr) {
        failures.push(
          `[no-unconstrained-tailwind] 禁止内联 style 裸阴影 ${keyName}: "${strVal.trim()}" (${file}：${shadowErr})`,
        );
      }
      continue;
    }

    if (INLINE_BLUR_PROPS.has(keyName)) {
      const blurErr = findBlurViolation(strVal);
      if (blurErr) {
        failures.push(
          `[no-unconstrained-tailwind] 禁止内联 style 裸模糊 ${keyName}: "${strVal.trim()}" (${file})`,
        );
      }
      continue;
    }

    if (INLINE_COLOR_PROPS.has(keyName)) {
      const colorErr = findColorViolation(keyName, strVal, true);
      if (colorErr) {
        failures.push(
          `[no-unconstrained-tailwind] 禁止内联 style 裸颜色 ${keyName}: "${strVal}" (${file})`,
        );
      }
    }
  }
}

function inspectInlineStyleExpr(rawExpr, ctx, visited = new Set()) {
  const expr = unwrapTsNode(rawExpr);
  if (!expr || typeof expr !== "object" || visited.has(expr)) return;
  visited.add(expr);

  if (expr.type === "ConditionalExpression") {
    inspectInlineStyleExpr(expr.consequent, ctx, visited);
    inspectInlineStyleExpr(expr.alternate, ctx, visited);
    return;
  }
  if (expr.type === "LogicalExpression") {
    inspectInlineStyleExpr(expr.left, ctx, visited);
    inspectInlineStyleExpr(expr.right, ctx, visited);
    return;
  }
  if (expr.type === "Identifier") {
    for (const boundNode of ctx.varBindings.get(expr.name) ?? []) {
      inspectInlineStyleExpr(boundNode, ctx, visited);
    }
    return;
  }
  if (expr.type === "MemberExpression") {
    for (const target of collectMemberTargetNodes(expr, ctx.varBindings)) {
      inspectInlineStyleExpr(target, ctx, visited);
    }
    return;
  }
  if (expr.type === "CallExpression") {
    const callee = unwrapTsNode(expr.callee);
    if (callee?.type === "Identifier") {
      for (const fnNode of ctx.fnBindings.get(callee.name) ?? []) {
        for (const retExpr of collectReturnExpressions(fnNode)) {
          inspectInlineStyleExpr(retExpr, ctx, visited);
        }
      }
    }
    return;
  }
  if (expr.type !== "ObjectExpression") return;

  for (const prop of expr.properties ?? []) {
    if (prop.type === "SpreadElement") {
      inspectInlineStyleExpr(prop.argument, ctx, visited);
      continue;
    }
    if (prop.type !== "Property" || prop.computed) continue;
    const keyName = getPropertyKeyName(prop);
    if (keyName) {
      inspectInlineStyleProp(keyName, prop.value, ctx);
    }
  }
}

function isTwoDigitZeroPadSlice(callNode) {
  const arg = callNode.arguments?.length === 1 ? unwrapTsNode(callNode.arguments[0]) : null;
  if (arg?.type !== "UnaryExpression" || arg.operator !== "-") return false;
  if (unwrapTsNode(arg.argument)?.type !== "Literal" || unwrapTsNode(arg.argument).value !== 2) return false;
  const obj = unwrapTsNode(unwrapTsNode(callNode.callee)?.object);
  if (obj?.type === "BinaryExpression" && obj.operator === "+") {
    const left = readStaticString(unwrapTsNode(obj.left));
    const right = readStaticString(unwrapTsNode(obj.right));
    return Boolean((left && /^0+$/.test(left)) || (right && /^0+$/.test(right)));
  }
  if (obj?.type === "TemplateLiteral" && (obj.expressions?.length ?? 0) > 0) {
    return (obj.quasis?.[0]?.value?.cooked ?? obj.quasis?.[0]?.value?.raw ?? "").endsWith("0");
  }
  if (obj?.type === "CallExpression") {
    const name = extractCalleeName(obj.callee);
    return name === "String" || name === "toString";
  }
  return false;
}

function isLocalTimecodeFormatterBody(fnNode, hasTimecodeName) {
  let hasTimeArithmetic = false;
  let hasBase60Arithmetic = false;
  let hasColonFormat = false;
  let hasZeroPad = false;
  walkAst(fnNode?.body, (node) => {
    if (
      node.type === "BinaryExpression" &&
      (node.operator === "/" || node.operator === "*" || node.operator === "%")
    ) {
      const left = unwrapTsNode(node.left);
      const right = unwrapTsNode(node.right);
      const leftVal = left?.type === "Literal" ? left.value : null;
      const rightVal = right?.type === "Literal" ? right.value : null;
      if (TIME_CONVERSION_DIVISORS.has(leftVal) || TIME_CONVERSION_DIVISORS.has(rightVal)) {
        hasTimeArithmetic = true;
      }
      if (
        (node.operator === "/" || node.operator === "%") &&
        (BASE60_DIVISORS.has(leftVal) || BASE60_DIVISORS.has(rightVal))
      ) {
        hasBase60Arithmetic = true;
      }
    } else if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = unwrapTsNode(node.left);
      const right = unwrapTsNode(node.right);
      if (readStaticString(left)?.includes(":") || readStaticString(right)?.includes(":")) {
        hasColonFormat = true;
      }
    } else if (node.type === "TemplateLiteral") {
      if (
        (node.expressions?.length ?? 0) > 0 &&
        (node.quasis ?? []).some((quasi) =>
          (quasi?.value?.cooked ?? quasi?.value?.raw ?? "").includes(":"),
        )
      ) {
        hasColonFormat = true;
      }
    } else if (node.type === "CallExpression") {
      const calleeName = extractCalleeName(node.callee);
      if (calleeName === "padStart" || (calleeName === "slice" && isTwoDigitZeroPadSlice(node))) {
        hasZeroPad = true;
      } else if (calleeName === "join" && readStaticString(node.arguments?.[0]) === ":") {
        hasColonFormat = true;
      }
    }
  });
  if (hasTimecodeName) {
    return hasTimeArithmetic && (hasColonFormat || hasZeroPad);
  }
  return hasBase60Arithmetic && hasColonFormat && hasZeroPad;
}

function inspectShortcutHintAttr(attrName, valueNode, ctx) {
  if (!valueNode) return;
  const expr = valueNode.type === "JSXExpressionContainer" ? valueNode.expression : valueNode;
  for (const branch of collectStaticValueBranches(expr, ctx.varBindings)) {
    walkAst(branch, (node) => {
      const text = readUiText(node);
      const match = typeof text === "string" ? SHORTCUT_HINT_PATTERN.exec(text) : null;
      if (!match || ctx.seen.has(`${attrName}:${match[0]}`)) return;
      ctx.seen.add(`${attrName}:${match[0]}`);
      ctx.failures.push(
        `[no-hardcoded-shortcut-copy] 禁止在 ${attrName} 中硬编码括号快捷键 "${match[0]}": ${ctx.file}（请使用 formatShortcutHint 统一组装）`,
      );
    });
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

  if (SRC_ROOT_FILE_PATTERN.test(file) && !SRC_ROOT_ALLOWED_FILES.has(file)) {
    failures.push(
      `[src-root-budget] src/ 根目录仅允许 src/main.tsx、src/App.tsx、src/mygo.ts、src/locales.ts: ${file}（请归入 src/features/、src/components/、src/api/ 或 src/lib/）`,
    );
  }

  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    failures.push(`[parse-error] 无法解析 TypeScript AST: ${file} (${first.message})`);
    return failures;
  }

  const program = parsed.program;

  if (file !== "src/mygo.ts") {
    const emoji = findUiEmoji(program);
    if (emoji) {
      failures.push(
        `[no-ui-emoji] 禁止在 UI 文本中使用 emoji "${emoji}": ${file}（请改用 src/components/ui/icons.tsx 图标组件）`,
      );
    }
  }

  const specifiers = [];
  const declaredClassNames = new Set();
  const isFeatureFile = file.startsWith("src/features/");
  const isEditorFeatureFile = EDITOR_FEATURE_FILE_PATTERN.test(file);
  const isTsxFile = file.startsWith("src/") && file.endsWith(".tsx");
  const isFormattersFile = file === "src/lib/formatters.ts";
  const isComponentFile = file.startsWith("src/components/");
  const isUiPrimitiveFile = file.startsWith("src/components/ui/");
  const isApiOrMygo = file === "src/mygo.ts" || file.startsWith("src/api/");
  const mygoRuntimeSymbols = allowedMygoRuntimeSymbols(file);
  const isI18nModule = file === I18N_MODULE_FILE;
  const isAsyncQueueAllowed =
    file === "src/lib/asyncQueue.ts" ||
    file.startsWith("src/api/") ||
    file.startsWith("src/features/canvas/");

  const recordSpecifier = (raw) => {
    if (typeof raw === "string" && raw) specifiers.push(raw);
  };

  let hasRawResourceChanged = false;
  const rawMygoEventAccesses = new Set();
  let hasFeatureExportClass = false;
  let hasFeatureUseSyncExternalStore = false;
  const forbiddenMygoRuntimeImports = new Set();
  const forbiddenLocalesImports = new Set();
  const forbiddenBaseUiSpecifiers = new Set();
  const varBindings = new Map();
  const fnBindings = new Map();
  const classEntryExprs = [];
  const inlineStyleExprs = [];
  const mediaFocusAttrs = [];
  const roleAttrs = [];
  const shortcutHintAttrs = [];
  const localTimecodeFormatters = new Set();

  const recordTimecodeFormatter = (fnNode, name) => {
    if (!isFormattersFile && isLocalTimecodeFormatterBody(fnNode, LOCAL_TIMECODE_NAME_PATTERN.test(name))) {
      localTimecodeFormatters.add(name);
    }
  };

  walkAst(program, (node) => {
    switch (node.type) {
      case "ClassDeclaration":
        if (node.id?.type === "Identifier") declaredClassNames.add(node.id.name);
        return;

      case "FunctionDeclaration":
        if (node.id?.type === "Identifier") {
          pushBinding(fnBindings, node.id.name, node);
          recordTimecodeFormatter(node, node.id.name);
        }
        return;

      case "VariableDeclarator":
        if (node.id?.type === "Identifier" && node.init) {
          pushBinding(varBindings, node.id.name, node.init);
          const init = unwrapTsNode(node.init);
          if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") {
            pushBinding(fnBindings, node.id.name, init);
            recordTimecodeFormatter(init, node.id.name);
          }
        }
        return;

      case "ImportDeclaration": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        if (!isApiOrMygo && raw === "mygo-runtime") {
          collectForbiddenMygoRuntimeImports(node, mygoRuntimeSymbols, forbiddenMygoRuntimeImports);
        }
        if (!isI18nModule && raw && LOCALES_MODULE_PATHS.has(resolveSrcModule(file, raw)) && hasRuntimeImportValue(node)) {
          forbiddenLocalesImports.add(raw);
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
          collectForbiddenMygoRuntimeExports(node, mygoRuntimeSymbols, forbiddenMygoRuntimeImports);
        }
        if (!isI18nModule && raw && LOCALES_MODULE_PATHS.has(resolveSrcModule(file, raw)) && hasRuntimeExportValue(node)) {
          forbiddenLocalesImports.add(raw);
        }
        if (isFeatureFile && node.declaration?.type === "ClassDeclaration") {
          hasFeatureExportClass = true;
        }
        return;
      }

      case "ExportDefaultDeclaration": {
        const decl = unwrapTsNode(node.declaration);
        if (isFeatureFile && (decl?.type === "ClassDeclaration" || decl?.type === "ClassExpression")) {
          hasFeatureExportClass = true;
        }
        if ((decl?.type === "FunctionDeclaration" && !decl.id) || decl?.type === "FunctionExpression" || decl?.type === "ArrowFunctionExpression") {
          recordTimecodeFormatter(decl, "default");
        }
        return;
      }

      case "ExportAllDeclaration": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isUiPrimitiveFile && raw && isBaseUiSpecifier(raw)) {
          forbiddenBaseUiSpecifiers.add(raw);
        }
        if (!isApiOrMygo && raw === "mygo-runtime") {
          forbiddenMygoRuntimeImports.add("*");
        }
        if (!isI18nModule && raw && LOCALES_MODULE_PATHS.has(resolveSrcModule(file, raw)) && hasRuntimeExportValue(node)) {
          forbiddenLocalesImports.add(raw);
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
        if (!isI18nModule && raw && LOCALES_MODULE_PATHS.has(resolveSrcModule(file, raw))) {
          forbiddenLocalesImports.add(raw);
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
          if (!isI18nModule && raw && LOCALES_MODULE_PATHS.has(resolveSrcModule(file, raw))) {
            forbiddenLocalesImports.add(raw);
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
        const memberName = getStaticMemberKey(node);
        if (memberName && RAW_MYGO_EVENT_NAMES.has(memberName)) {
          rawMygoEventAccesses.add(memberName);
          if (memberName === "resourceChanged") hasRawResourceChanged = true;
        }
        return;
      }

      case "MethodDefinition": {
        if (node.value?.type === "FunctionExpression") {
          const methodName = !node.computed && node.key?.type === "Identifier"
            ? node.key.name
            : (readStaticString(node.key) ?? "<method>");
          recordTimecodeFormatter(node.value, methodName);
        }
        return;
      }

      case "Property": {
        const keyName = node.computed ? null : getPropertyKeyName(node);
        if (keyName && node.value && CLASS_NAME_ENTRY_PATTERN.test(keyName)) {
          classEntryExprs.push({ expr: node.value, asObjectKeys: false });
        }
        const val = node.value ? unwrapTsNode(node.value) : null;
        if (val?.type === "FunctionExpression" || val?.type === "ArrowFunctionExpression") {
          recordTimecodeFormatter(val, keyName ?? "<anonymous>");
        }
        return;
      }

      case "JSXAttribute": {
        if (node.name?.type !== "JSXIdentifier") return;
        if (CLASS_NAME_ENTRY_PATTERN.test(node.name.name) && node.value) {
          classEntryExprs.push({ expr: node.value, asObjectKeys: false });
          return;
        }
        if (MEDIA_FOCUS_ATTR_NAMES.has(node.name.name) && node.value) {
          mediaFocusAttrs.push({ name: node.name.name, value: node.value });
          return;
        }
        if (isFeatureFile && node.name.name === "role" && node.value) {
          roleAttrs.push({ value: node.value });
          return;
        }
        if (isTsxFile && SHORTCUT_HINT_ATTR_NAMES.has(node.name.name) && node.value) {
          shortcutHintAttrs.push({ name: node.name.name, value: node.value });
          return;
        }
        if (node.name.name === "style" && node.value?.type === "JSXExpressionContainer") {
          inlineStyleExprs.push(node.value.expression);
        }
        return;
      }

      case "CallExpression": {
        if (isFeatureFile && isUseSyncExternalStoreCall(node.callee)) {
          hasFeatureUseSyncExternalStore = true;
        }
        const calleeName = extractCalleeName(node.callee);
        if (calleeName && CLASS_COMBINER_NAMES.has(calleeName)) {
          for (const arg of node.arguments ?? []) {
            classEntryExprs.push({ expr: arg, asObjectKeys: true });
          }
        }
        if (isApiOrMygo || !Array.isArray(node.arguments) || node.arguments.length === 0) return;
        const eventName = readStaticString(node.arguments[0]);
        if (!eventName || !RAW_MYGO_EVENT_NAMES.has(eventName)) return;
        if (calleeName && SUBSCRIPTION_CALLEE_NAMES.has(calleeName)) {
          rawMygoEventAccesses.add(eventName);
          if (eventName === "resourceChanged") hasRawResourceChanged = true;
        }
        return;
      }

      default:
        return;
    }
  });

  const classCtx = {
    out: [],
    varBindings,
    fnBindings,
    visitedExpr: new Set(),
    visitedObjKeys: new Set(),
  };
  for (const entry of classEntryExprs) {
    collectClassStringsFromExpr(entry.expr, classCtx, entry.asObjectKeys);
  }
  const seenTailwindTokens = new Set();
  const seenInternalUiClasses = new Set();
  const classOptions = { location: file, allowBaseUiData: isUiPrimitiveFile };
  for (const str of classCtx.out) {
    inspectTailwindClassString(str, classOptions, seenTailwindTokens, failures);
    if (isFeatureFile) {
      for (const token of str.split(/\s+/)) {
        if (
          token &&
          UI_PRIMITIVE_INTERNAL_CLASS_PATTERN.test(token) &&
          !seenInternalUiClasses.has(token)
        ) {
          seenInternalUiClasses.add(token);
          failures.push(
            `[no-ui-primitive-internal-class] 禁止在 src/features/ 直接拼接 UI 原语内部控件类 "${token}": ${file}（请直接复用 src/components/ui/ 封装组件）`,
          );
        }
      }
    }
  }

  const seenInvalidMediaFocus = new Set();
  for (const attr of mediaFocusAttrs) {
    const expr =
      attr.value.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
    const branches = collectStaticValueBranches(expr, varBindings);
    for (const branch of branches) {
      const val = readStaticString(branch);
      if (!val) continue;
      if (!ALLOWED_MEDIA_FOCUS_VALUES.has(val)) {
        const key = `${attr.name}=${val}`;
        if (!seenInvalidMediaFocus.has(key)) {
          seenInvalidMediaFocus.add(key);
          failures.push(
            `[invalid-media-focus] ${file} 的 ${attr.name}="${val}" 非法（仅允许 outer / inset / inset-overlay）`,
          );
        }
      }
    }
  }

  const seenCompositeRoles = new Set();
  for (const attr of roleAttrs) {
    const expr =
      attr.value.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
    for (const branch of collectStaticValueBranches(expr, varBindings)) {
      const val = readStaticString(branch);
      if (val && FORBIDDEN_COMPOSITE_ROLES.has(val) && !seenCompositeRoles.has(val)) {
        seenCompositeRoles.add(val);
        failures.push(
          `[no-handwritten-composite-role] 禁止在 src/features/ 手写 role="${val}": ${file}（请复用 src/components/ui/ 的 Tabs / RadioGroup 原语）`,
        );
      }
    }
  }

  const shortcutCtx = { varBindings, file, seen: new Set(), failures };
  for (const attr of shortcutHintAttrs) {
    inspectShortcutHintAttr(attr.name, attr.value, shortcutCtx);
  }

  for (const fnName of localTimecodeFormatters) {
    failures.push(
      `[no-local-timecode-formatter] 禁止在 src/lib/formatters.ts 外自造时间码格式化函数 "${fnName}": ${file}（请复用 formatFrameTimestampMillis / formatFrameTimestampTenths）`,
    );
  }

  const styleCtx = { file, failures, varBindings, fnBindings };
  for (const styleExpr of inlineStyleExprs) {
    inspectInlineStyleExpr(styleExpr, styleCtx);
  }

  if (isFeatureFile && !hasFeatureExportClass && exportsDeclaredClass(program, declaredClassNames)) {
    hasFeatureExportClass = true;
  }

  const selfFeature = featureOfPath(file);
  const reportedCrossTargets = new Set();
  const reportedComponentTargets = new Set();
  let reportedMygo = false;
  let reportedAsyncQueue = false;
  let reportedEditorDialog = false;

  for (const raw of specifiers) {
    const resolved = resolveSrcModule(file, raw);
    if (!resolved) continue;

    if (isEditorFeatureFile && resolved === "src/components/ui/dialog" && !reportedEditorDialog) {
      reportedEditorDialog = true;
      failures.push(
        `[editor-no-direct-dialog] 禁止编辑器 feature 直接导入或再导出 src/components/ui/dialog: ${file} -> ${raw}（请经 MediaEditorShell / ImageEditorShell / ConfirmDialog 复用）`,
      );
    }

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
    const allowedHint = isI18nModule
      ? "src/lib/i18n.ts 仅允许 isMyGo/locale/direction/onLocaleChange"
      : "仅保留 onFileDrop/FileDrop 等桌面事件";
    failures.push(
      `[mygo-only-in-api] 禁止在 src/api/ 之外导入 mygo-runtime 底层通信符号 (${Array.from(forbiddenMygoRuntimeImports).sort().join(", ")}): ${file}（${allowedHint}；业务 IPC 统一经 src/api/client.ts）`,
    );
  }

  if (forbiddenLocalesImports.size > 0) {
    failures.push(
      `[locales-boundary] 禁止在 src/lib/i18n.ts 之外以运行时值导入或再导出 src/locales.ts (${Array.from(forbiddenLocalesImports).sort().join(", ")}): ${file}（请经 src/lib/i18n.ts 的 useLocale/activeMessages 响应式访问）`,
    );
  }

  if (hasRawResourceChanged) {
    failures.push(
      `[resource-changed-restricted] 禁止在 src/api/ 之外直接订阅或访问原始 resourceChanged: ${file}（请经 src/api/events.ts 的 subscribeResourceChanges 或 src/api/queries.ts 接入）`,
    );
  }

  if (rawMygoEventAccesses.has("textStream")) {
    failures.push(
      `[text-stream-restricted] 禁止在 src/api/ 之外直接订阅或访问原始 textStream 事件: ${file}（请经 src/api/events.ts 的 subscribeTextStream 或 src/api/textStream.ts 接入）`,
    );
  }

  if (rawMygoEventAccesses.has("taskProgress")) {
    failures.push(
      `[task-progress-restricted] 禁止在 src/api/ 之外直接订阅或访问原始 taskProgress 事件: ${file}（请经 src/api/events.ts 的 subscribeTaskProgress 接入）`,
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
    process.exitCode = 1;
  }
}
