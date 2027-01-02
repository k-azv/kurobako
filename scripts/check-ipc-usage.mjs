/**
 * 桌面 IPC 前端生产引用门禁（基于 vite/oxc 真实 TypeScript/TSX AST 解析，零白名单、零例外）
 *
 * 强制守卫以下契约：
 * - src/mygo.ts 通过 call("<Service>.<Method>") 暴露的每一个桌面 IPC 方法，
 *   都必须在 src/ 生产代码（排除 src/mygo.ts 与 tests/）中至少存在 1 处静态引用
 * - 禁止对 IPC 服务对象使用动态下标访问或动态解构（如 api.nodes[action]、const { [action]: fn } = api.nodes），
 *   避免绕过静态可达性分析
 * - 按词法作用域解析本地别名与参数遮蔽，防止跨函数同名变量掩盖未使用绑定
 *
 * 挂入 bun run check:reachability 与 bun run verify:full（不放入日常增量 bun run verify，
 * 避免阻塞“先写后端绑定、下一笔提交接前端”的原子提交节奏）
 *
 * 门禁维护铁律：
 * 严禁新增白名单、豁免列表、源码忽略注释或基线列表绕过报错；
 * 确属测试专用入口须下沉至测试夹具，废弃绑定须同步从 cmd/kurobako/bindings.go 与 src/mygo.ts 删除
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseSync } from "vite";

const TS_EXTENSION_PATTERN = /\.(?:ts|tsx|mts|cts)$/;
const MYGO_FILE = "src/mygo.ts";
const CLIENT_FILE = "src/api/client.ts";

const SKIP_TYPE_NODES = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSTypeAnnotation",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSTypeQuery",
  "TSTypeReference",
  "TSImportType",
  "TSDeclareFunction",
]);

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const BLOCK_SCOPE_NODES = new Set([
  "BlockStatement",
  "CatchClause",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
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

function walkAst(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visitor);
    return;
  }
  if (typeof node.type !== "string") return;
  if (visitor(node) === false) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
      continue;
    }
    if (value && typeof value === "object") {
      walkAst(value, visitor);
    }
  }
}

function createScope(parent = null) {
  return { parent, bindings: new Map() };
}

function lookupScope(scope, name) {
  let cur = scope;
  while (cur) {
    if (cur.bindings.has(name)) {
      return cur.bindings.get(name);
    }
    cur = cur.parent;
  }
  return null;
}

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ParenthesizedExpression" ||
      cur.type === "ChainExpression"
    ) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

function staticPropertyKey(prop) {
  if (!prop) return null;
  if (!prop.computed && prop.key?.type === "Identifier") {
    return prop.key.name;
  }
  if (prop.key?.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value;
  }
  return null;
}

function memberPropertyName(node) {
  if (!node.computed && node.property?.type === "Identifier") {
    return node.property.name;
  }
  if (node.computed && node.property?.type === "Literal" && typeof node.property.value === "string") {
    return node.property.value;
  }
  return null;
}

function resolveImportTarget(fromFile, specifier) {
  if (typeof specifier !== "string") return null;
  if (specifier.startsWith("@/")) {
    return `src/${specifier.slice(2)}`.replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "");
  }
  if (specifier.startsWith(".")) {
    const dir = path.posix.dirname(fromFile);
    const resolved = path.posix.normalize(path.posix.join(dir, specifier));
    return resolved.replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "");
  }
  return null;
}

function extractCallIpcName(fnNode) {
  let ipcName = null;
  walkAst(fnNode.body, (node) => {
    if (ipcName !== null) return false;
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "call" &&
      node.arguments?.[0]?.type === "Literal" &&
      typeof node.arguments[0].value === "string"
    ) {
      ipcName = node.arguments[0].value;
      return false;
    }
  });
  return ipcName;
}

function extractObjectMethods(obj) {
  const methods = new Map();
  for (const prop of obj.properties) {
    if (prop.type !== "Property") continue;
    const methodName = staticPropertyKey(prop);
    const fn = unwrapExpr(prop.value);
    if (!methodName || !fn) continue;
    if (fn.type !== "FunctionExpression" && fn.type !== "ArrowFunctionExpression") continue;
    const ipcName = extractCallIpcName(fn);
    if (ipcName) {
      methods.set(methodName, ipcName);
    }
  }
  return methods;
}

function extractMygoServices(mygoSource) {
  const parsed = parseSync(MYGO_FILE, mygoSource);
  if (parsed.errors.length > 0) {
    throw new Error(`解析 ${MYGO_FILE} 失败: ${parsed.errors[0].message}`);
  }
  const services = new Map();
  for (const stmt of parsed.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.declaration?.type !== "VariableDeclaration") {
      continue;
    }
    for (const decl of stmt.declaration.declarations) {
      if (decl.id?.type !== "Identifier") continue;
      const obj = unwrapExpr(decl.init);
      if (obj?.type !== "ObjectExpression") continue;
      const methods = extractObjectMethods(obj);
      if (methods.size > 0) {
        services.set(decl.id.name, methods);
      }
    }
  }
  return services;
}

function collectMygoImportAliases(program, services) {
  const localToService = new Map();
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    if (resolveImportTarget(CLIENT_FILE, stmt.source?.value) !== "src/mygo") continue;
    for (const spec of stmt.specifiers ?? []) {
      if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
      const exported = spec.imported?.name ?? spec.imported?.value;
      if (services.has(exported)) {
        localToService.set(spec.local.name, exported);
      }
    }
  }
  return localToService;
}

function extractClientApiMapping(clientSource, services) {
  const parsed = parseSync(CLIENT_FILE, clientSource);
  if (parsed.errors.length > 0) {
    throw new Error(`解析 ${CLIENT_FILE} 失败: ${parsed.errors[0].message}`);
  }
  const localToService = collectMygoImportAliases(parsed.program, services);
  const apiKeyToService = new Map();
  for (const stmt of parsed.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.declaration?.type !== "VariableDeclaration") {
      continue;
    }
    for (const decl of stmt.declaration.declarations) {
      if (decl.id?.type !== "Identifier" || decl.id.name !== "api") continue;
      const obj = unwrapExpr(decl.init);
      if (obj?.type !== "ObjectExpression") continue;
      for (const prop of obj.properties) {
        if (prop.type !== "Property") continue;
        const key = staticPropertyKey(prop);
        const val = unwrapExpr(prop.value);
        if (key && val?.type === "Identifier" && localToService.has(val.name)) {
          apiKeyToService.set(key, localToService.get(val.name));
        }
      }
    }
  }
  return apiKeyToService;
}

function resolveRef(expr, scope, apiKeyToService, services) {
  const node = unwrapExpr(expr);
  if (!node) return null;
  if (node.type === "Identifier") {
    return lookupScope(scope, node.name);
  }
  if (node.type !== "MemberExpression") return null;
  const parentRef = resolveRef(node.object, scope, apiKeyToService, services);
  const propName = memberPropertyName(node);
  if (!parentRef || !propName) return null;
  if (parentRef.kind === "client-ns" && propName === "api") {
    return { kind: "api" };
  }
  if (parentRef.kind === "mygo-ns" && services.has(propName)) {
    return { kind: "service", service: propName };
  }
  if (parentRef.kind === "api" && apiKeyToService.has(propName)) {
    return { kind: "service", service: apiKeyToService.get(propName) };
  }
  return null;
}

function recordMygoImportSpecifiers(specifiers, services, bindings) {
  for (const spec of specifiers) {
    if (spec.type === "ImportNamespaceSpecifier") {
      bindings.set(spec.local.name, { kind: "mygo-ns" });
      continue;
    }
    if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
    const exported = spec.imported?.name ?? spec.imported?.value;
    if (services.has(exported)) {
      bindings.set(spec.local.name, { kind: "service", service: exported });
    }
  }
}

function recordClientImportSpecifiers(specifiers, bindings) {
  for (const spec of specifiers) {
    if (spec.type === "ImportNamespaceSpecifier") {
      bindings.set(spec.local.name, { kind: "client-ns" });
      continue;
    }
    if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
    const exported = spec.imported?.name ?? spec.imported?.value;
    if (exported === "api") {
      bindings.set(spec.local.name, { kind: "api" });
    }
  }
}

function collectFileImportBindings(normalizedFile, program, services) {
  const rootScope = createScope(null);
  if (normalizedFile === CLIENT_FILE) {
    rootScope.bindings.set("api", { kind: "api" });
  }
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const target = resolveImportTarget(normalizedFile, stmt.source?.value);
    if (target === "src/mygo") {
      recordMygoImportSpecifiers(stmt.specifiers ?? [], services, rootScope.bindings);
    } else if (target === "src/api/client") {
      recordClientImportSpecifiers(stmt.specifiers ?? [], rootScope.bindings);
    }
  }
  return rootScope;
}

function shadowPatternIdentifiers(pattern, scope) {
  if (!pattern || typeof pattern !== "object") return;
  switch (pattern.type) {
    case "Identifier":
      scope.bindings.set(pattern.name, null);
      return;
    case "AssignmentPattern":
      shadowPatternIdentifiers(pattern.left, scope);
      return;
    case "RestElement":
      shadowPatternIdentifiers(pattern.argument, scope);
      return;
    case "ArrayPattern":
      for (const el of pattern.elements ?? []) shadowPatternIdentifiers(el, scope);
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties ?? []) {
        shadowPatternIdentifiers(prop.type === "RestElement" ? prop.argument : prop.value, scope);
      }
      return;
    default:
      return;
  }
}

function resolveChildPropertyRef(initRef, key, ctx) {
  if (initRef.kind === "api" && ctx.apiKeyToService.has(key)) {
    return { kind: "service", service: ctx.apiKeyToService.get(key) };
  }
  if (initRef.kind === "mygo-ns" && ctx.services.has(key)) {
    return { kind: "service", service: key };
  }
  if (initRef.kind === "client-ns" && key === "api") {
    return { kind: "api" };
  }
  return null;
}

function bindPatternToRef(pattern, initRef, scope, ctx) {
  if (!pattern) return;
  if (pattern.type === "AssignmentPattern") {
    bindPatternToRef(pattern.left, initRef, scope, ctx);
    return;
  }
  if (pattern.type === "Identifier") {
    scope.bindings.set(pattern.name, initRef);
    return;
  }
  if (pattern.type !== "ObjectPattern") {
    shadowPatternIdentifiers(pattern, scope);
    return;
  }
  if (!initRef) {
    shadowPatternIdentifiers(pattern, scope);
    return;
  }
  for (const prop of pattern.properties ?? []) {
    if (prop.type === "RestElement") {
      if (initRef.kind === "service" || initRef.kind === "api" || initRef.kind === "mygo-ns") {
        ctx.errors.push(
          `[dynamic-ipc-access] ${ctx.file}: 禁止对 IPC 服务对象使用 rest 解构，请改为显式具名调用`,
        );
      }
      shadowPatternIdentifiers(prop.argument, scope);
      continue;
    }
    if (prop.type !== "Property") continue;
    const key = staticPropertyKey(prop);
    if (!key) {
      if (initRef.kind === "service" || initRef.kind === "api" || initRef.kind === "mygo-ns") {
        ctx.errors.push(
          `[dynamic-ipc-access] ${ctx.file}: 禁止对 IPC 服务对象使用动态键解构，请改为显式具名调用`,
        );
      }
      shadowPatternIdentifiers(prop.value, scope);
      continue;
    }
    if (initRef.kind === "service") {
      ctx.used.add(`${initRef.service}.${key}`);
      shadowPatternIdentifiers(prop.value, scope);
      continue;
    }
    const childRef = resolveChildPropertyRef(initRef, key, ctx);
    bindPatternToRef(prop.value, childRef, scope, ctx);
  }
}

function inspectChildNodes(node, scope, ctx) {
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) visitScoped(item, scope, ctx);
    } else if (value && typeof value === "object") {
      visitScoped(value, scope, ctx);
    }
  }
}

function visitFunctionNode(node, scope, ctx) {
  if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") {
    scope.bindings.set(node.id.name, null);
  }
  const fnScope = createScope(scope);
  if (node.type === "FunctionExpression" && node.id?.type === "Identifier") {
    fnScope.bindings.set(node.id.name, null);
  }
  for (const param of node.params ?? []) {
    if (param?.type === "AssignmentPattern") {
      visitScoped(param.right, fnScope, ctx);
    }
    shadowPatternIdentifiers(param, fnScope);
  }
  visitScoped(node.body, fnScope, ctx);
}

function visitVariableDeclarator(node, scope, ctx) {
  const isClientApiDef =
    ctx.file === CLIENT_FILE &&
    scope.parent === null &&
    node.id?.type === "Identifier" &&
    node.id.name === "api";
  if (node.init) {
    visitScoped(node.init, scope, ctx);
  }
  if (isClientApiDef) return;
  const initRef = node.init
    ? resolveRef(node.init, scope, ctx.apiKeyToService, ctx.services)
    : null;
  bindPatternToRef(node.id, initRef, scope, ctx);
}

function visitScoped(node, scope, ctx) {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  if (SKIP_TYPE_NODES.has(node.type)) return;

  if (FUNCTION_NODES.has(node.type)) {
    visitFunctionNode(node, scope, ctx);
    return;
  }
  if (node.type === "ClassDeclaration" && node.id?.type === "Identifier") {
    scope.bindings.set(node.id.name, null);
  }
  if (node.type === "VariableDeclarator") {
    visitVariableDeclarator(node, scope, ctx);
    return;
  }
  if (node.type === "MemberExpression") {
    const targetRef = resolveRef(node.object, scope, ctx.apiKeyToService, ctx.services);
    if (targetRef?.kind === "service") {
      const propName = memberPropertyName(node);
      if (propName) {
        ctx.used.add(`${targetRef.service}.${propName}`);
      } else if (node.computed) {
        ctx.errors.push(
          `[dynamic-ipc-access] ${ctx.file}: 禁止对 IPC 服务 ${targetRef.service} 使用动态下标访问，请改为显式具名调用`,
        );
      }
    }
  }

  let nextScope = scope;
  if (BLOCK_SCOPE_NODES.has(node.type)) {
    nextScope = createScope(scope);
    if (node.type === "CatchClause" && node.param) {
      shadowPatternIdentifiers(node.param, nextScope);
    }
  }
  inspectChildNodes(node, nextScope, ctx);
}

function inspectFileIpcUsage(normalizedFile, source, ctx) {
  const parsed = parseSync(normalizedFile, source);
  if (parsed.errors.length > 0) {
    ctx.errors.push(`[ipc-parse] ${normalizedFile}: ${parsed.errors[0].message}`);
    return;
  }
  const rootScope = collectFileImportBindings(normalizedFile, parsed.program, ctx.services);
  if (rootScope.bindings.size === 0) return;

  const fileCtx = { ...ctx, file: normalizedFile };
  visitScoped(parsed.program, rootScope, fileCtx);
}

export function inspectIpcUsage({ mygoSource, clientSource, files }) {
  const services = extractMygoServices(mygoSource);
  if (services.size === 0) {
    return [`[ipc-parse] ${MYGO_FILE} 未解析到任何 IPC 服务绑定`];
  }
  const apiKeyToService = extractClientApiMapping(clientSource, services);
  if (apiKeyToService.size === 0) {
    return [`[ipc-parse] ${CLIENT_FILE} 未解析到 api 服务映射`];
  }

  const used = new Set();
  const errors = [];
  const ctx = { apiKeyToService, services, used, errors };

  for (const { file, source } of files) {
    const normalizedFile = file.replaceAll("\\", "/");
    if (normalizedFile === MYGO_FILE) continue;
    inspectFileIpcUsage(normalizedFile, source, ctx);
  }

  for (const [serviceName, methods] of services) {
    for (const [methodName, ipcName] of methods) {
      if (!used.has(`${serviceName}.${methodName}`)) {
        errors.push(
          `[unused-ipc] ${ipcName} (${serviceName}.${methodName}) 在 src/ 生产代码中零引用；请补接前端消费或从 cmd/kurobako/bindings.go 移除绑定`,
        );
      }
    }
  }

  return errors;
}

function main() {
  const mygoSource = fs.readFileSync(MYGO_FILE, "utf8");
  const clientSource = fs.readFileSync(CLIENT_FILE, "utf8");
  const files = walkTypeScriptFiles("src")
    .filter((file) => file !== MYGO_FILE)
    .sort()
    .map((file) => ({ file, source: fs.readFileSync(file, "utf8") }));

  const errors = inspectIpcUsage({ mygoSource, clientSource, files });
  if (errors.length > 0) {
    console.error("桌面 IPC 前端引用门禁失败：\n" + errors.map((line) => `  - ${line}`).join("\n"));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
