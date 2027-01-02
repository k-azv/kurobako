/**
 * 统一跨平台打包包装入口：仅在目标包含 windows/* 时前置编译零 GUI 伴生控制台 CLI
 * 到 resources/windows-<arch>/bin/kurobako.exe 并交由 mygo build 签名、打包与热更新；
 * 非 Windows 目标零开销直透 mygo build
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPANION_PKG = "./cmd/cli";
const COMPANION_NAME = "kurobako.exe";

function hostGoPlatform() {
  const goos = process.platform === "win32" ? "windows" : process.platform;
  const goarch = process.arch === "x64" ? "amd64" : process.arch;
  return `${goos}/${goarch}`;
}

function parseTargetPlatforms(args) {
  let raw = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === "-platform" || arg === "--platform") {
      raw = args[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg.startsWith("-platform=")) {
      raw = arg.slice("-platform=".length);
      continue;
    }
    if (arg.startsWith("--platform=")) {
      raw = arg.slice("--platform=".length);
    }
  }
  const value = raw === null || raw.trim() === "" ? hostGoPlatform() : raw;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveWindowsArches(targets) {
  const arches = new Set();
  for (const target of targets) {
    const slash = target.indexOf("/");
    if (slash <= 0) continue;
    const goos = target.slice(0, slash);
    const goarch = target.slice(slash + 1);
    if (goos === "windows" && goarch) {
      arches.add(goarch);
    }
  }
  return Array.from(arches);
}

function resolveMygoCommand(rootDir) {
  const binDir = path.join(rootDir, "node_modules", ".bin");
  const names = process.platform === "win32" ? ["mygo.exe", "mygo.cmd", "mygo"] : ["mygo"];
  for (const name of names) {
    const candidate = path.join(binDir, name);
    if (fs.existsSync(candidate)) return [candidate];
  }
  const pathCheck = spawnSync(process.platform === "win32" ? "where" : "which", ["mygo"], {
    encoding: "utf8",
  });
  if (pathCheck.status === 0 && pathCheck.stdout.trim()) {
    return [pathCheck.stdout.trim().split(/\r?\n/)[0]];
  }
  return ["go", "tool", "mygo"];
}

async function readAppVersion(rootDir) {
  const configPath = path.join(rootDir, "mygo.config.ts");
  const mod = await import(pathToFileURL(configPath).href);
  const version = mod?.default?.version;
  return typeof version === "string" && version.trim() ? version.trim() : "0.1.0";
}

function removeEmptyDirIfCreated(dir, createdDirs) {
  if (!createdDirs.has(dir)) return;
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
    }
  } catch {
    // Best-effort cleanup of empty staging dirs created by this script.
  }
}

function buildWindowsCompanion(rootDir, arches, version) {
  const createdFiles = [];
  const createdDirs = new Set();
  for (const arch of arches) {
    const platformDir = path.join(rootDir, "resources", `windows-${arch}`);
    const binDir = path.join(platformDir, "bin");
    if (!fs.existsSync(platformDir)) createdDirs.add(platformDir);
    if (!fs.existsSync(binDir)) createdDirs.add(binDir);
    fs.mkdirSync(binDir, { recursive: true });
    const outPath = path.join(binDir, COMPANION_NAME);
    createdFiles.push(outPath);

    const result = spawnSync(
      "go",
      [
        "build",
        "-trimpath",
        "-ldflags",
        `-s -w -X main.version=${version}`,
        "-o",
        outPath,
        COMPANION_PKG,
      ],
      {
        cwd: rootDir,
        stdio: "inherit",
        env: {
          ...process.env,
          CGO_ENABLED: "0",
          GOOS: "windows",
          GOARCH: arch,
        },
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      return { status: result.status ?? 1, createdFiles, createdDirs };
    }
  }
  return { status: 0, createdFiles, createdDirs };
}

function cleanupCompanionArtifacts(createdFiles, createdDirs) {
  for (const file of createdFiles) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Best-effort cleanup so working tree stays clean after packaging.
    }
  }
  const sortedDirs = Array.from(createdDirs).sort((left, right) => right.length - left.length);
  for (const dir of sortedDirs) {
    removeEmptyDirIfCreated(dir, createdDirs);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const targets = parseTargetPlatforms(args);
  const winArches = resolveWindowsArches(targets);
  let createdFiles = [];
  let createdDirs = new Set();

  try {
    if (winArches.length > 0) {
      const version = await readAppVersion(REPO_ROOT);
      const built = buildWindowsCompanion(REPO_ROOT, winArches, version);
      createdFiles = built.createdFiles;
      createdDirs = built.createdDirs;
      if (built.status !== 0) {
        process.exitCode = built.status;
        return;
      }
    }

    const mygoCmd = resolveMygoCommand(REPO_ROOT);
    const useShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(mygoCmd[0]);
    const result = spawnSync(mygoCmd[0], [...mygoCmd.slice(1), "build", ...args], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: process.env,
      shell: useShell,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (createdFiles.length > 0 || createdDirs.size > 0) {
      cleanupCompanionArtifacts(createdFiles, createdDirs);
    }
  }
}

await main();
