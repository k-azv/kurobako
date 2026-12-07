import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", "build", "dist", ".git", ".scratch", "__pycache__"]);

const MAX_LINES = {
  e2eSuite: 1200,
  goTest: 1000,
  tsTest: 1100, // 校准于当前最大单文件 tests/nodeDraftController.undo.test.ts (1038 行)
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

// 2. E2E 反模式禁令（scripts/e2e/suites/*.py）
const e2eAntiPatterns = [
  { name: "importlib", regex: /\bimportlib\b/ },
  { name: "--headed", regex: /--headed\b/ },
  { name: "tempfile.TemporaryDirectory", regex: /\bTemporaryDirectory\b/ },
  { name: "BaseHTTPRequestHandler", regex: /\bBaseHTTPRequestHandler\b/ },
];

for (const file of allFiles) {
  if (!/^scripts\/e2e\/suites\/[^/]+\.py$/.test(file)) continue;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.trimStart().startsWith("#")) continue;
    for (const rule of e2eAntiPatterns) {
      if (rule.regex.test(line)) {
        failures.push(`[e2e] ${file}:${idx + 1} 禁止使用 ${rule.name}`);
      }
    }
  }
}

// 3. 前端硬睡眠禁令（tests/**/*.test.ts*）
const sleepPattern = /\bsetTimeout\s*\([^,]+,\s*(\d[\d_]*)/g;
for (const file of allFiles) {
  if (!file.startsWith("tests/") || !/\.test\.tsx?$/.test(file)) continue;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const prev = idx > 0 ? lines[idx - 1] : "";
    if (line.includes("// allow-sleep:") || prev.includes("// allow-sleep:")) continue;
    sleepPattern.lastIndex = 0;
    for (const match of line.matchAll(sleepPattern)) {
      const delayMs = Number(match[1].replaceAll("_", ""));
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

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exit(1);
}
