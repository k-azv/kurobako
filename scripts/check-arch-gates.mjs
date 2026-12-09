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

function inspectFile(file, failures) {
  if (/\/index\.(?:ts|tsx|mts|cts)$/.test(file)) {
    failures.push(
      `[no-barrel] 禁止 barrel 入口文件: ${file}（请直接导入具名模块，严禁添加白名单）`,
    );
  }

  const source = fs.readFileSync(file, "utf8");
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    failures.push(`[parse-error] 无法解析 TypeScript AST: ${file} (${first.message})`);
    return;
  }

  const program = parsed.program;
  const specifiers = [];
  const declaredClassNames = new Set();
  const isFeatureFile = file.startsWith("src/features/");
  const isComponentFile = file.startsWith("src/components/");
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

  walkAst(program, (node) => {
    switch (node.type) {
      case "ClassDeclaration":
        if (node.id?.type === "Identifier") declaredClassNames.add(node.id.name);
        return;

      case "ImportDeclaration": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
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
        if (!isApiOrMygo && raw === "mygo-runtime") {
          forbiddenMygoRuntimeImports.add("*");
        }
        return;
      }

      case "ImportExpression": {
        const raw = readStaticString(node.source);
        recordSpecifier(raw);
        if (!isApiOrMygo && raw === "mygo-runtime") {
          forbiddenMygoRuntimeImports.add("import()");
        }
        return;
      }

      case "TSImportEqualsDeclaration": {
        if (node.moduleReference?.type === "TSExternalModuleReference") {
          const raw = readStaticString(node.moduleReference.expression);
          recordSpecifier(raw);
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

      case "CallExpression": {
        if (isFeatureFile && isUseSyncExternalStoreCall(node.callee)) {
          hasFeatureUseSyncExternalStore = true;
        }
        if (isApiOrMygo || !Array.isArray(node.arguments) || node.arguments.length === 0) return;
        if (readStaticString(node.arguments[0]) !== "resourceChanged") return;
        const calleeName = extractCalleeName(node.callee);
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
}

const sourceFiles = walkTypeScriptFiles("src").sort();
const failures = [];

for (const file of sourceFiles) {
  inspectFile(file, failures);
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n\n`);
  process.stderr.write(
    "架构门禁未通过：严禁通过新增白名单、豁免条目或 ignore 绕过报错；请按上述指引调整业务代码边界后重跑 bun run check:arch\n",
  );
  process.exit(1);
}
