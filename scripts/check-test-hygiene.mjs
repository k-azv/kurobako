import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", "build", "dist", ".git", ".scratch", "__pycache__"]);

const MAX_LINES = {
  e2eSuite: 1200,
  goTest: 1000,
  tsTest: 1100,
};

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
    const rel = dir === "." ? entry.name : path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function countLines(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  if (content.length === 0) return 0;
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

const allFiles = walkFiles(".").sort();
const failures = [];

// 1. 历史/碎片命名禁令
for (const file of allFiles) {
  const base = path.posix.basename(file);
  if (file.startsWith("scripts/") && /^e2e-ticket.*\.py$/.test(base)) {
    failures.push(`[naming] 禁止遗留 Ticket 命名脚本: ${file}`);
  }
  if (file.startsWith("tests/") && /\.[0-9]+\.test\.tsx?$/.test(base)) {
    failures.push(`[naming] 禁止机械数字分片前端测试: ${file}`);
  }
  if (/_group[0-9]+_test\.go$/.test(base) || base.endsWith("_baseline_test.go")) {
    failures.push(`[naming] 禁止历史分组或基线命名 Go 测试: ${file}`);
  }
}

// 2. E2E 反模式禁令（scripts/e2e/**/*.py）
const e2eAntiPatterns = [
  { name: "importlib", regex: /\bimportlib\b/ },
  { name: "--headed", regex: /--headed\b/ },
  { name: "tempfile.TemporaryDirectory", regex: /\bTemporaryDirectory\b/ },
  { name: "BaseHTTPRequestHandler", regex: /\bBaseHTTPRequestHandler\b/ },
];
// 仅共享基座允许直接持有临时目录与本地假 HTTP 服务
const e2eInfraAntiPatternOwners = new Map([
  ["scripts/e2e/harness.py", new Set(["tempfile.TemporaryDirectory"])],
  [
    "scripts/e2e/fake_provider.py",
    new Set(["BaseHTTPRequestHandler", "tempfile.TemporaryDirectory"]),
  ],
]);

for (const file of allFiles) {
  if (!file.startsWith("scripts/e2e/") || !file.endsWith(".py")) continue;
  const exempt = e2eInfraAntiPatternOwners.get(file);
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.trimStart().startsWith("#")) continue;
    for (const rule of e2eAntiPatterns) {
      if (exempt?.has(rule.name)) continue;
      if (rule.regex.test(line)) {
        failures.push(`[e2e] ${file}:${idx + 1} 禁止使用 ${rule.name}`);
      }
    }
  }
}

// 2b. E2E Python 语法、未定义自由变量与等待反模式 AST 校验
const pyAstResult = spawnSync("python3", ["scripts/check-python-e2e-ast.py"], {
  encoding: "utf8",
});
if (pyAstResult.error) {
  failures.push(`[e2e-py-ast] 无法执行 python3 scripts/check-python-e2e-ast.py: ${pyAstResult.error.message}`);
} else if (pyAstResult.status !== 0) {
  const details = `${pyAstResult.stderr ?? ""}${pyAstResult.stdout ?? ""}`.trim();
  failures.push(details || `[e2e-py-ast] check-python-e2e-ast.py 失败 (exit ${pyAstResult.status})`);
}

// 3. 前端硬睡眠与原型链遮蔽禁令（tests/**/*.ts*）
const sleepPattern =
  /\bsetTimeout\s*\([^,]+,\s*(\d[\d_]*)|\b(?:sleep|delay|waitMs|waitForMs)\s*\(\s*(\d[\d_]*)/g;
const protoRectShadowPattern =
  /\b(?:HTMLElement|SVGElement)\.prototype\.getBoundingClientRect\s*=\s*(?!function\b)[a-zA-Z_$][\w$]*\s*;/;
for (const file of allFiles) {
  if (!file.startsWith("tests/") || !/\.tsx?$/.test(file)) continue;
  const isTestEntry = /\.test\.tsx?$/.test(file);
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const prev = idx > 0 ? lines[idx - 1] : "";
    if (line.trimStart().startsWith("//")) continue;
    if (protoRectShadowPattern.test(line)) {
      failures.push(
        `[ts-proto-shadow] ${file}:${idx + 1} 禁止直接赋值还原子类 prototype.getBoundingClientRect（会遮蔽 Element.prototype），请保存 ownPropertyDescriptor 或 Reflect.deleteProperty`,
      );
    }
    if (!isTestEntry || line.includes("// allow-sleep:") || prev.includes("// allow-sleep:")) continue;
    sleepPattern.lastIndex = 0;
    for (const match of line.matchAll(sleepPattern)) {
      const delayMs = Number((match[1] ?? match[2]).replaceAll("_", ""));
      if (Number.isFinite(delayMs) && delayMs >= 200) {
        failures.push(
          `[ts-sleep] ${file}:${idx + 1} 禁止 >= 200ms 的硬睡眠 (${delayMs}ms)，请使用条件等待/伪时钟或标注 // allow-sleep:`,
        );
      }
    }
  }
}

// 4. 单文件体量上限护栏
for (const file of allFiles) {
  if (/^scripts\/e2e\/suites\/[^/]+\.py$/.test(file)) {
    const lineCount = countLines(file);
    if (lineCount > MAX_LINES.e2eSuite) {
      failures.push(`[size] ${file} 为 ${lineCount} 行，超过上限 ${MAX_LINES.e2eSuite}`);
    }
  } else if (file.endsWith("_test.go")) {
    const lineCount = countLines(file);
    if (lineCount > MAX_LINES.goTest) {
      failures.push(`[size] ${file} 为 ${lineCount} 行，超过上限 ${MAX_LINES.goTest}`);
    }
  } else if (file.startsWith("tests/") && /\.test\.tsx?$/.test(file)) {
    const lineCount = countLines(file);
    if (lineCount > MAX_LINES.tsTest) {
      failures.push(`[size] ${file} 为 ${lineCount} 行，超过上限 ${MAX_LINES.tsTest}`);
    }
  }
}

// 5. E2E data-testid 静态交叉校验（scripts/e2e/**/*.py 引用的固定字面量必须在 src/ 中可解析）
const srcTestIDStrings = new Set();
const srcTestIDPrefixes = new Set();
const srcTestIDSuffixes = new Set();

for (const file of allFiles) {
  if (!file.startsWith("src/") || !/\.tsx?$/.test(file)) continue;
  const content = fs.readFileSync(file, "utf8");
  for (const match of content.matchAll(/(?:data-testid|testID)\s*=\s*["']([a-z][a-z0-9-]*)["']/g)) {
    srcTestIDStrings.add(match[1]);
  }
  for (const match of content.matchAll(/["'`]([a-z][a-z0-9]*(?:-[a-z0-9]+)+)["'`]/g)) {
    srcTestIDStrings.add(match[1]);
  }
  for (const match of content.matchAll(/`([a-z][a-z0-9-]*-)\$\{/g)) {
    srcTestIDPrefixes.add(match[1]);
  }
  for (const match of content.matchAll(
    /(?:prefix|testIDPrefix|testIdPrefix)\s*[:=]\s*["']([a-z][a-z0-9-]*)["']/g,
  )) {
    srcTestIDPrefixes.add(`${match[1]}-`);
  }
  for (const match of content.matchAll(/\$\{[^}]+\}(-[a-z0-9-]+)`/g)) {
    srcTestIDSuffixes.add(match[1]);
  }
}

function isKnownSrcTestID(tid) {
  if (srcTestIDStrings.has(tid)) return true;
  for (const pre of srcTestIDPrefixes) {
    if (tid.startsWith(pre)) return true;
  }
  for (const suf of srcTestIDSuffixes) {
    if (tid.endsWith(suf) && srcTestIDStrings.has(tid.slice(0, -suf.length))) return true;
  }
  return false;
}

const e2eTestIDPattern = /\[data-testid=(?:"([a-z0-9-]+)"|'([a-z0-9-]+)'|([a-z0-9-]+))\]/g;
for (const file of allFiles) {
  if (!file.startsWith("scripts/e2e/") || !file.endsWith(".py")) continue;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) continue;
    if (
      line.includes("# allow-removed-testid:") ||
      /\bassert\s+not\s+(?:dom\.)?exists\(/.test(trimmed)
    ) {
      continue;
    }
    e2eTestIDPattern.lastIndex = 0;
    for (const match of line.matchAll(e2eTestIDPattern)) {
      const tid = match[1] ?? match[2] ?? match[3];
      if (!isKnownSrcTestID(tid)) {
        failures.push(
          `[e2e-testid] ${file}:${idx + 1} 引用了未在 src/ 声明的 data-testid="${tid}"（若刻意断言已移除元素请标注 # allow-removed-testid:）`,
        );
      }
    }
  }
}

// 6. E2E 跨模块私有符号导入禁令（scripts/e2e/**/*.py 禁止 from e2e.<mod> import _...）
const e2eFromImportPattern = /^from\s+(e2e\.[a-zA-Z0-9_.]+)\s+import\s+(\([\s\S]*?\)|[^\n#]+)/gm;
for (const file of allFiles) {
  if (!file.startsWith("scripts/e2e/") || !file.endsWith(".py")) continue;
  const content = fs.readFileSync(file, "utf8");
  e2eFromImportPattern.lastIndex = 0;
  for (const match of content.matchAll(e2eFromImportPattern)) {
    const modName = match[1];
    const body = match[2].replace(/[()]/g, "").replace(/#[^\n]*/g, "");
    const lineNo = content.slice(0, match.index ?? 0).split(/\r?\n/).length;
    for (const rawPart of body.split(",")) {
      const symbol = rawPart.trim().split(/\s+as\s+/)[0]?.trim() ?? "";
      if (/^_[a-zA-Z0-9_]+$/.test(symbol)) {
        failures.push(
          `[e2e-private-import] ${file}:${lineNo} 禁止跨模块导入私有符号 ${modName}.${symbol}（请提升为无下划线公共辅助函数）`,
        );
      }
    }
  }
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
}
