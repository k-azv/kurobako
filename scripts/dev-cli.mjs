/**
 * 开发态 CLI 调用入口：通过零 GUI 依赖的 cmd/cli 默认连接 `mygo dev` 使用的 "Kurobako Dev" 数据目录
 */
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_APP_NAME = "Kurobako Dev";

function hasDataDirFlag(args) {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) return true;
  }
  return false;
}

function defaultDevDataDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", DEV_APP_NAME);
  }
  if (process.platform === "win32") {
    const base = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(base, DEV_APP_NAME);
  }
  const base =
    process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
      ? process.env.XDG_CONFIG_HOME
      : path.join(os.homedir(), ".config");
  return path.join(base, DEV_APP_NAME);
}

const args = process.argv.slice(2);
const env = { ...process.env, CGO_ENABLED: "0" };
if (!env.KUROBAKO_DATA_DIR && !hasDataDirFlag(args)) {
  env.KUROBAKO_DATA_DIR = defaultDevDataDir();
}

const result = spawnSync("go", ["run", "./cmd/cli", ...args], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env,
});
if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
