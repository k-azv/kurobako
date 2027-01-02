/**
 * Go 全程序生产可达性门禁（调用 go.mod 锁定的 golang.org/x/tools/cmd/deadcode，零白名单、零例外）
 *
 * 通过 go list -json ./... 收集全部非测试基座生产包（排除在非测试文件中直接导入 testing / net/http/httptest
 * 的独立测试基座包），从 cmd/kurobako 等 main 入口（含 bindings.go 绑定入口）沿调用图做静态可达性分析并排除 *_test.go；
 * 任何仅靠测试维持、失去最后一个生产 import 的孤立包或未调用生产函数/方法均直接拦截
 *
 * 挂入 bun run check:reachability 与 bun run verify:full（不放入日常增量 bun run verify，
 * 避免阻塞“先写后端与单测、下一笔提交接入入口”的原子开发节奏）
 */
import { spawnSync } from "node:child_process";

const TEST_HARNESS_IMPORTS = new Set(["testing", "net/http/httptest"]);
const GO_ENV = { ...process.env, CGO_ENABLED: "0" };

function parseGoListStream(raw) {
  const packages = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let idx = 0; idx < raw.length; idx += 1) {
    const ch = raw[idx];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = idx;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        packages.push(JSON.parse(raw.slice(start, idx + 1)));
        start = -1;
      }
    }
  }
  return packages;
}

function listProductionPackages() {
  const listed = spawnSync("go", ["list", "-json", "./..."], {
    encoding: "utf8",
    env: GO_ENV,
  });
  if (listed.error) {
    console.error(`执行 go list 失败：${listed.error.message}`);
    process.exit(1);
  }
  if (listed.status !== 0) {
    if (listed.stdout) process.stdout.write(listed.stdout);
    if (listed.stderr) process.stderr.write(listed.stderr);
    process.exit(listed.status ?? 1);
  }

  const packages = parseGoListStream(listed.stdout);
  const targets = packages
    .filter((pkg) => {
      const imports = Array.isArray(pkg.Imports) ? pkg.Imports : [];
      return !imports.some((imp) => TEST_HARNESS_IMPORTS.has(imp));
    })
    .map((pkg) => pkg.ImportPath)
    .filter(Boolean);

  if (targets.length === 0) {
    console.error("go list 未解析到任何生产 Go 包");
    process.exit(1);
  }
  return targets;
}

const prodPackages = listProductionPackages();
const result = spawnSync("go", ["tool", "deadcode", "-test=false", ...prodPackages], {
  encoding: "utf8",
  env: GO_ENV,
});

if (result.error) {
  console.error(`执行 go tool deadcode 失败：${result.error.message}`);
  process.exit(1);
}

if (result.status !== 0) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}

const findings = result.stdout
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean);

if (findings.length > 0) {
  console.error(
    "Go 生产可达性门禁失败（以下函数在生产入口不可达，请删除死代码或将测试辅助下沉至 *_test.go）：\n" +
      findings.map((line) => `  - ${line}`).join("\n"),
  );
  process.exit(1);
}
