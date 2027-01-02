#!/usr/bin/env python3
"""跨平台零依赖增量快检入口：按 Git 变更集裁剪检查与受影响测试"""

from __future__ import annotations

import argparse
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import time

REPO_ROOT = Path(__file__).resolve().parent.parent

FRONTEND_GLOBAL_CONFIGS = {
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "tsconfig.json",
    "tsconfig.test.json",
    "mygo.config.ts",
    "knip.json",
    ".oxlintrc.json",
    ".oxfmtrc.json",
    "scripts/verify.py",
}

GO_GLOBAL_CONFIGS = {
    "go.mod",
    "go.sum",
    "mygo.config.ts",
    "scripts/build.mjs",
    "scripts/windows/installer.nsh",
    "scripts/verify.py",
}

CSS_IMPLICIT_TESTS = [
    "tests/styleTokens.test.ts",
    "tests/focusModality.test.tsx",
    "tests/uiPrimitives.test.tsx",
    "tests/canvasMinimap.test.tsx",
    "tests/canvasMinimapGroupsSearch.test.tsx",
    "tests/canvasMultiSelection.test.tsx",
    "tests/versionSelector.test.tsx",
    "tests/imageAnnotateEngine.test.ts",
    "tests/imageAnnotateModal.test.tsx",
]

STYLE_GATE_SCRIPTS = {
    "scripts/check-arch-gates.mjs",
    "scripts/check-doc-links.mjs",
    "scripts/check-style-gates.mjs",
}

GUARDRAIL_GATE_SCRIPTS = {
    "scripts/check-test-hygiene.mjs",
    "scripts/check-python-e2e-ast.py",
    "scripts/check-ipc-usage.mjs",
    "scripts/check-go-deadcode.mjs",
}

ARCH_GUARD_RUN = (
    "Test(ModuleDependencies|ModuleDependencyRules|NoCGO|NoTransitiveMyGo|"
    "DomainPackageDocGo|ModuleReadmeSymbols|WireStructJSONTags)"
)


@dataclass(frozen=True)
class CommandStep:
    label: str
    cmd: list[str]
    env_extra: dict[str, str | None] | None = None
    fail_on_stdout: bool = False


@dataclass(frozen=True)
class ChangeSet:
    base_ref: str
    base_sha: str
    branch: str
    all_files: list[str]
    uncommitted_files: set[str]
    existing_files: set[str]


@dataclass
class GoGraph:
    module_path: str
    pkg_dirs: dict[str, str]
    dir_to_pkg: dict[str, str]
    reverse_deps: dict[str, set[str]]
    embed_owners: dict[str, set[str]]


@dataclass(frozen=True)
class VerificationPlan:
    changes: ChangeSet
    escalation_reasons: list[str]
    checks: list[CommandStep]
    frontend_full: bool
    frontend_changed_base: str | None
    frontend_implicit_tests: list[str]
    go_packages: list[str]
    go_trimpath: bool
    go_sqlitecore_path: str | None
    go_sqlitecore_source: str


def run_capture(
    cmd: list[str],
    env_extra: dict[str, str | None] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    if env_extra:
        for key, value in env_extra.items():
            if value is None:
                env.pop(key, None)
            else:
                env[key] = value
    return subprocess.run(
        cmd,
        cwd=REPO_ROOT,
        env=env,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        check=False,
    )


def git_lines(args: list[str]) -> list[str]:
    proc = run_capture(["git", *args])
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return [line.strip().replace("\\", "/") for line in proc.stdout.splitlines() if line.strip()]


def git_rev_exists(rev: str) -> bool:
    return run_capture(["git", "rev-parse", "--verify", "--quiet", rev]).returncode == 0


def git_resolve_sha(rev: str) -> str:
    proc = run_capture(["git", "rev-parse", "--verify", rev])
    if proc.returncode != 0:
        raise RuntimeError(f"无法解析 Git 基准 {rev!r}: {proc.stderr.strip()}")
    return proc.stdout.strip()


def resolve_local_bin(name: str) -> list[str]:
    local_dir = REPO_ROOT / "node_modules" / ".bin"
    candidates = [f"{name}.cmd", name] if os.name == "nt" else [name]
    for candidate in candidates:
        path = local_dir / candidate
        if path.is_file():
            return [str(path)]
    found = shutil.which(name)
    if found:
        return [found]
    return ["bun", "x", "--no-install", name]


def collect_changes(explicit_base: str | None) -> ChangeSet:
    branch_proc = run_capture(["git", "branch", "--show-current"])
    branch = branch_proc.stdout.strip() if branch_proc.returncode == 0 else ""

    uncommitted: set[str] = set()
    if git_rev_exists("HEAD"):
        uncommitted.update(git_lines(["diff", "--name-only", "HEAD"]))
    uncommitted.update(git_lines(["diff", "--name-only", "--cached"]))
    uncommitted.update(git_lines(["ls-files", "--others", "--exclude-standard"]))

    if explicit_base is not None:
        base_ref = explicit_base
        base_sha = git_resolve_sha(explicit_base)
    elif branch in ("main", "master"):
        # 主分支只验证工作区未提交变更；工作区干净时仅回退至 HEAD~1，避免误扫本地领先 origin/main 的已合入历史
        if uncommitted or not git_rev_exists("HEAD~1"):
            base_ref = "HEAD"
            base_sha = git_resolve_sha("HEAD")
        else:
            base_ref = "HEAD~1"
            base_sha = git_resolve_sha("HEAD~1")
    else:
        base_ref = "HEAD"
        for candidate in ("refs/heads/main", "refs/remotes/origin/main"):
            if git_rev_exists(candidate):
                mb = run_capture(["git", "merge-base", "HEAD", candidate])
                if mb.returncode == 0 and mb.stdout.strip():
                    base_ref = mb.stdout.strip()
                    break
        base_sha = git_resolve_sha(base_ref)

    all_files = set(uncommitted)
    if base_sha != git_resolve_sha("HEAD"):
        all_files.update(git_lines(["diff", "--name-only", base_sha, "HEAD"]))

    sorted_files = sorted(all_files)
    existing = {rel for rel in sorted_files if (REPO_ROOT / rel).is_file()}
    return ChangeSet(
        base_ref=base_ref,
        base_sha=base_sha,
        branch=branch or "(detached)",
        all_files=sorted_files,
        uncommitted_files=uncommitted,
        existing_files=existing,
    )


def user_cache_dir() -> Path | None:
    if sys.platform == "win32":
        local_app_data = os.environ.get("LocalAppData", "")
        return Path(local_app_data) if local_app_data else None
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches"
    xdg_cache = os.environ.get("XDG_CACHE_HOME", "")
    if xdg_cache:
        return Path(xdg_cache)
    return Path.home() / ".cache"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _load_sqlitecore_manifest_entry() -> tuple[str | None, str | None, str | None]:
    mod_proc = run_capture(
        ["go", "list", "-m", "-f", "{{.Dir}}", "github.com/egoist/mygo"],
        {"CGO_ENABLED": "0"},
    )
    env_proc = run_capture(["go", "env", "GOOS", "GOARCH"], {"CGO_ENABLED": "0"})
    if mod_proc.returncode != 0 or env_proc.returncode != 0:
        return None, None, "go-metadata-unavailable"

    mygo_dir = mod_proc.stdout.strip()
    go_env_lines = [line.strip() for line in env_proc.stdout.splitlines() if line.strip()]
    if not mygo_dir or len(go_env_lines) < 2:
        return None, None, "go-env-incomplete"

    manifest_path = (
        Path(mygo_dir) / "plugins" / "sqlite" / "internal" / "sqlitecore" / "mygo-plugin.json"
    )
    if not manifest_path.is_file():
        return None, None, "manifest-missing"

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None, None, "manifest-invalid"

    platform_key = f"{go_env_lines[0]}-{go_env_lines[1]}"
    entry: dict[str, str] | None = None
    for lib in manifest.get("libraries", []):
        if lib.get("name") == "Sqlitecore":
            files = lib.get("files", {})
            if isinstance(files, dict) and isinstance(files.get(platform_key), dict):
                entry = files[platform_key]
            break
    if not entry:
        return None, None, f"platform-missing:{platform_key}"

    name = entry.get("name", "")
    expected_sha = entry.get("sha256", "").lower()
    if not name or not expected_sha:
        return None, None, "manifest-entry-incomplete"
    return name, expected_sha, None


def _resolve_cached_sqlitecore(
    name: str | None = None,
    expected_sha: str | None = None,
) -> tuple[str | None, str]:
    cache_dir = user_cache_dir()
    if cache_dir is None:
        return None, "no-cache-dir"
    if not name or not expected_sha:
        name, expected_sha, err = _load_sqlitecore_manifest_entry()
        if err or not name or not expected_sha:
            return None, err or "manifest-entry-incomplete"

    candidate = cache_dir / "mygo" / "natives" / expected_sha / name
    if not candidate.is_file():
        return None, "native-not-cached"

    try:
        actual_sha = sha256_file(candidate).lower()
    except OSError:
        return None, "unreadable"
    if actual_sha != expected_sha:
        return None, f"sha256-mismatch:{actual_sha[:12]}"
    return str(candidate.resolve()), "verified"


def resolve_go_trimpath() -> tuple[bool, str | None, str]:
    override = os.environ.get("MYGO_NATIVE_SQLITECORE", "")
    if not override:
        cached_path, cache_status = _resolve_cached_sqlitecore()
        return cached_path is not None, cached_path, cache_status

    # 按调用方 cwd 解析相对路径，后续统一覆写为绝对路径避免 go test 切换子包目录后失效
    candidate = Path(override).resolve()
    name, expected_sha, err = _load_sqlitecore_manifest_entry()
    invalid_reason: str | None = None
    if not candidate.is_file():
        invalid_reason = "missing"
    elif err or not expected_sha:
        invalid_reason = err or "manifest-entry-incomplete"
    else:
        try:
            actual_sha = sha256_file(candidate).lower()
        except OSError:
            invalid_reason = "unreadable"
        else:
            if actual_sha != expected_sha:
                invalid_reason = f"sha256-mismatch:{actual_sha[:12]}"
    if invalid_reason is None:
        return True, str(candidate), "env-verified"

    if not err and name and expected_sha:
        cached_path, _ = _resolve_cached_sqlitecore(name, expected_sha)
        if cached_path is not None:
            return True, cached_path, f"env-invalid-fallback-cache:{invalid_reason}"
    return False, None, f"env-unverified:{invalid_reason}"


def sqlitecore_env_override(
    go_sqlitecore_path: str | None,
    go_sqlitecore_source: str,
) -> dict[str, str | None]:
    if go_sqlitecore_path is not None:
        return {"MYGO_NATIVE_SQLITECORE": go_sqlitecore_path}
    if go_sqlitecore_source.startswith("env-unverified:"):
        return {"MYGO_NATIVE_SQLITECORE": None}
    return {}


def load_go_graph() -> GoGraph | None:
    mod_proc = run_capture(["go", "list", "-m", "-f", "{{.Path}}"], {"CGO_ENABLED": "0"})
    list_proc = run_capture(["go", "list", "-json", "./..."], {"CGO_ENABLED": "0"})
    if mod_proc.returncode != 0 or list_proc.returncode != 0:
        return None
    module_path = mod_proc.stdout.strip()
    if not module_path:
        return None

    decoder = json.JSONDecoder()
    raw = list_proc.stdout
    idx = 0
    pkgs: list[dict[str, object]] = []
    while idx < len(raw):
        while idx < len(raw) and raw[idx].isspace():
            idx += 1
        if idx >= len(raw):
            break
        try:
            obj, idx = decoder.raw_decode(raw, idx)
        except json.JSONDecodeError:
            return None
        if not isinstance(obj, dict) or obj.get("Error"):
            return None
        pkgs.append(obj)

    pkg_dirs: dict[str, str] = {}
    dir_to_pkg: dict[str, str] = {}
    reverse_deps: dict[str, set[str]] = {}
    embed_owners: dict[str, set[str]] = {}

    for pkg in pkgs:
        import_path = str(pkg.get("ImportPath", ""))
        raw_dir = pkg.get("Dir")
        if not import_path or not isinstance(raw_dir, str):
            return None
        try:
            rel_dir = Path(raw_dir).resolve().relative_to(REPO_ROOT).as_posix()
        except ValueError:
            return None
        pkg_dirs[import_path] = rel_dir
        dir_to_pkg[rel_dir] = import_path
        reverse_deps.setdefault(import_path, set())

    for pkg in pkgs:
        import_path = str(pkg.get("ImportPath", ""))
        rel_dir = pkg_dirs[import_path]
        for key in ("Imports", "TestImports", "XTestImports"):
            deps = pkg.get(key)
            if not isinstance(deps, list):
                continue
            for dep in deps:
                if dep in pkg_dirs and dep != import_path:
                    reverse_deps.setdefault(str(dep), set()).add(import_path)
        for key in ("EmbedFiles", "TestEmbedFiles", "XTestEmbedFiles"):
            embeds = pkg.get(key)
            if not isinstance(embeds, list):
                continue
            for embed in embeds:
                embed_rel = (
                    str(embed).replace("\\", "/")
                    if rel_dir == "."
                    else f"{rel_dir}/{str(embed).replace(chr(92), '/')}"
                )
                embed_owners.setdefault(embed_rel, set()).add(import_path)

    return GoGraph(
        module_path=module_path,
        pkg_dirs=pkg_dirs,
        dir_to_pkg=dir_to_pkg,
        reverse_deps=reverse_deps,
        embed_owners=embed_owners,
    )


def pkg_spec(import_path: str, graph: GoGraph) -> str:
    rel_dir = graph.pkg_dirs[import_path]
    return "." if rel_dir == "." else f"./{rel_dir}"


def is_internal_readme(rel_path: str) -> bool:
    return rel_path.startswith("internal/") and rel_path.endswith("/README.md")


def is_pure_doc_file(rel_path: str) -> bool:
    if is_internal_readme(rel_path):
        return False
    return rel_path.endswith(".md") or rel_path.startswith("docs/")


def is_css_file(rel_path: str) -> bool:
    if rel_path == "src/style.css":
        return True
    return rel_path.startswith("src/styles/") and rel_path.endswith(".css")


def is_frontend_code_or_test(rel_path: str) -> bool:
    if rel_path.startswith(("src/", "tests/")):
        return True
    if rel_path.startswith("scripts/") and rel_path.endswith(".mjs"):
        return True
    if rel_path in ("index.html",) or rel_path.startswith("vite.config."):
        return True
    return False


def is_desktop_contract_file(rel_path: str) -> bool:
    if rel_path in ("src/mygo.ts", "cmd/kurobako/bindings.go"):
        return True
    return (
        rel_path.startswith("cmd/kurobako/desktop")
        and "/" not in rel_path.removeprefix("cmd/kurobako/")
        and rel_path.endswith(".go")
    )


def build_plan(changes: ChangeSet, force_full: bool) -> VerificationPlan:
    files = changes.all_files
    escalation_reasons: list[str] = []

    if force_full:
        escalation_reasons.append("--full")
    for rel in files:
        if rel in FRONTEND_GLOBAL_CONFIGS:
            escalation_reasons.append(f"frontend-config:{rel}")
        if rel in GO_GLOBAL_CONFIGS and rel not in FRONTEND_GLOBAL_CONFIGS:
            escalation_reasons.append(f"go-config:{rel}")

    frontend_full = force_full or any(rel in FRONTEND_GLOBAL_CONFIGS for rel in files)
    go_full = force_full or any(rel in GO_GLOBAL_CONFIGS for rel in files)
    docs_full = force_full or "package.json" in files or "scripts/verify.py" in files
    i18n_full = force_full or "package.json" in files or "scripts/verify.py" in files

    has_md = any(rel.endswith(".md") for rel in files)
    has_internal_readme = any(is_internal_readme(rel) for rel in files)
    has_locales = any(
        rel.startswith("locales/") or rel == "scripts/check-i18n.mjs" for rel in files
    )
    has_go_file = any(rel.endswith(".go") for rel in files)
    has_css = any(is_css_file(rel) for rel in files)
    has_frontend = any(is_frontend_code_or_test(rel) for rel in files)
    has_test_hygiene_scope = any(
        rel.startswith(("tests/", "scripts/"))
        or rel.endswith("_test.go")
        or (rel.startswith("src/") and rel.endswith((".ts", ".tsx")))
        for rel in files
    )
    has_src_ts = any(
        rel.startswith("src/") and rel.endswith((".ts", ".tsx")) for rel in files
    )
    has_style_gate_script = any(rel in STYLE_GATE_SCRIPTS for rel in files)
    has_guardrail_gate_script = any(
        rel in GUARDRAIL_GATE_SCRIPTS or rel.startswith("scripts/e2e/") for rel in files
    )
    has_non_doc_file = any(not is_pure_doc_file(rel) for rel in files)

    go_packages: list[str] = []
    has_go_embed = False
    if go_full:
        go_packages = ["./..."]
    else:
        need_go = (
            has_go_file
            or has_locales
            or has_internal_readme
            or "src/styles/tokens.css" in files
            or any(is_desktop_contract_file(rel) for rel in files)
            or has_non_doc_file
        )
        if need_go:
            graph = load_go_graph()
            if graph is None:
                escalation_reasons.append("go-graph-unavailable")
                go_packages = ["./..."]
            else:
                seeds: set[str] = set()
                direct_pkgs: set[str] = set()
                fallback_all = False
                for rel in files:
                    if rel in graph.embed_owners:
                        has_go_embed = True
                        seeds.update(graph.embed_owners[rel])
                    if rel.endswith(".go"):
                        parent = PurePosixPath(rel).parent.as_posix()
                        pkg = graph.dir_to_pkg.get(parent)
                        if pkg is None:
                            escalation_reasons.append(f"go-pkg-unresolved:{rel}")
                            fallback_all = True
                            break
                        seeds.add(pkg)
                    elif rel.startswith("locales/"):
                        pkg = graph.dir_to_pkg.get("locales")
                        if pkg:
                            seeds.add(pkg)
                    elif rel == "src/styles/tokens.css":
                        pkg = graph.dir_to_pkg.get("internal/mediajob")
                        if pkg:
                            direct_pkgs.add(pkg)
                    elif is_internal_readme(rel):
                        pkg = graph.dir_to_pkg.get("internal/platform")
                        if pkg:
                            direct_pkgs.add(pkg)
                    if is_desktop_contract_file(rel):
                        desktop_pkg = graph.dir_to_pkg.get("cmd/kurobako")
                        if desktop_pkg:
                            direct_pkgs.add(desktop_pkg)
                    if rel.endswith("_test.go") and rel in changes.existing_files:
                        testkit_pkg = graph.dir_to_pkg.get("internal/testkit")
                        if testkit_pkg:
                            direct_pkgs.add(testkit_pkg)

                if fallback_all:
                    go_packages = ["./..."]
                elif seeds or direct_pkgs:
                    closure: set[str] = set(seeds) | set(direct_pkgs)
                    queue = deque(seeds)
                    while queue:
                        current = queue.popleft()
                        for rev in graph.reverse_deps.get(current, ()):
                            if rev not in closure:
                                closure.add(rev)
                                queue.append(rev)
                    go_packages = sorted(
                        (pkg_spec(p, graph) for p in closure),
                        key=lambda s: (s == "./cmd/kurobako", s),
                    )

    go_trimpath = False
    go_sqlitecore_path: str | None = None
    go_sqlitecore_source = "unused"
    if go_packages:
        go_trimpath, go_sqlitecore_path, go_sqlitecore_source = resolve_go_trimpath()
    sqlitecore_env = sqlitecore_env_override(go_sqlitecore_path, go_sqlitecore_source)

    checks: list[CommandStep] = []
    if docs_full or has_md or has_internal_readme:
        checks.append(CommandStep("check:docs", ["bun", "scripts/check-doc-links.mjs"]))
    if i18n_full or has_locales:
        checks.append(CommandStep("check:i18n", ["bun", "scripts/check-i18n.mjs"]))

    gomaxprocs_check = os.environ.get("GOMAXPROCS") or "4"
    if frontend_full or has_frontend:
        checks.extend(
            [
                CommandStep(
                    "typecheck:app",
                    [*resolve_local_bin("tsc"), "--noEmit"],
                    {"GOMAXPROCS": gomaxprocs_check},
                ),
                CommandStep(
                    "typecheck:test",
                    [*resolve_local_bin("tsc"), "--noEmit", "-p", "tsconfig.test.json"],
                    {"GOMAXPROCS": gomaxprocs_check},
                ),
                CommandStep("lint", [*resolve_local_bin("oxlint"), "--threads=4", "."]),
                CommandStep("format:check", [*resolve_local_bin("oxfmt"), "--check", "src"]),
                CommandStep("check:styles", ["bun", "scripts/check-style-gates.mjs"]),
                CommandStep("check:arch:web", ["bun", "scripts/check-arch-gates.mjs"]),
                CommandStep("check:dead", [*resolve_local_bin("knip"), "--no-progress"]),
            ]
        )

    if frontend_full or has_test_hygiene_scope:
        checks.append(CommandStep("check:tests", ["bun", "scripts/check-test-hygiene.mjs"]))

    if go_full or has_go_file:
        if go_full:
            gofmt_targets = ["."]
        else:
            gofmt_targets = [
                rel for rel in files if rel.endswith(".go") and rel in changes.existing_files
            ]
        if gofmt_targets:
            checks.append(
                CommandStep("gofmt", ["gofmt", "-l", *gofmt_targets], fail_on_stdout=True)
            )
        checks.append(
            CommandStep(
                "vet:mygo",
                [*resolve_local_bin("mygo"), "vet", "."],
                {"CGO_ENABLED": "0", "GOMAXPROCS": gomaxprocs_check, **sqlitecore_env},
            )
        )
        checks.append(
            CommandStep(
                "check:arch:go",
                ["go", "test", "./internal/platform", "-run", ARCH_GUARD_RUN],
                {"CGO_ENABLED": "0", "GOMAXPROCS": gomaxprocs_check, **sqlitecore_env},
            )
        )
    else:
        if has_go_embed:
            checks.append(
                CommandStep(
                    "vet:mygo",
                    [*resolve_local_bin("mygo"), "vet", "."],
                    {"CGO_ENABLED": "0", "GOMAXPROCS": gomaxprocs_check, **sqlitecore_env},
                )
            )
        if has_internal_readme:
            checks.append(
                CommandStep(
                    "check:readme-symbols",
                    ["go", "test", "./internal/platform", "-run", "TestModuleReadmeSymbols"],
                    {"CGO_ENABLED": "0", "GOMAXPROCS": gomaxprocs_check, **sqlitecore_env},
                )
            )

    if force_full:
        checks.append(
            CommandStep(
                "check:reachability",
                ["bun", "run", "check:reachability"],
                sqlitecore_env or None,
            )
        )

    # 前端隐式读取依赖（node:fs / createRequire）不被 bun test --changed 的静态 import 图覆盖
    implicit_tests: list[str] = []
    if not frontend_full:
        seen_implicit: set[str] = set()

        def add_implicit(items: list[str]) -> None:
            for item in items:
                if item not in seen_implicit and (REPO_ROOT / item).is_file():
                    seen_implicit.add(item)
                    implicit_tests.append(item)

        if has_css:
            add_implicit(CSS_IMPLICIT_TESTS)
        if has_src_ts or has_go_file or has_style_gate_script:
            add_implicit(["tests/styleTokens.test.ts", "tests/guardrailGates.test.ts"])
        if has_css or has_guardrail_gate_script:
            add_implicit(["tests/guardrailGates.test.ts"])
        if has_locales:
            add_implicit(["tests/i18nGate.test.ts"])

    frontend_changed_base: str | None = None
    if not frontend_full and has_frontend:
        frontend_changed_base = changes.base_sha

    return VerificationPlan(
        changes=changes,
        escalation_reasons=escalation_reasons,
        checks=checks,
        frontend_full=frontend_full,
        frontend_changed_base=frontend_changed_base,
        frontend_implicit_tests=implicit_tests,
        go_packages=go_packages,
        go_trimpath=go_trimpath,
        go_sqlitecore_path=go_sqlitecore_path,
        go_sqlitecore_source=go_sqlitecore_source,
    )


def build_test_steps(plan: VerificationPlan) -> list[CommandStep]:
    steps: list[CommandStep] = []
    if plan.frontend_full:
        steps.append(CommandStep("test:web:full", ["bun", "run", "test"]))
    else:
        if plan.frontend_changed_base is not None:
            steps.append(
                CommandStep(
                    "test:web:changed",
                    [
                        "bun",
                        "test",
                        f"--changed={plan.frontend_changed_base}",
                        "--parallel=2",
                        "--no-isolate",
                        "--timeout=15000",
                        "--pass-with-no-tests",
                        "--no-orphans",
                    ],
                )
            )
        if plan.frontend_implicit_tests:
            implicit_cmd = ["bun", "test", "--timeout=15000", "--no-orphans"]
            if len(plan.frontend_implicit_tests) > 1:
                implicit_cmd.extend(["--parallel=2", "--no-isolate"])
            implicit_cmd.extend(plan.frontend_implicit_tests)
            steps.append(CommandStep("test:web:implicit", implicit_cmd))

    if plan.go_packages:
        cmd = ["go", "test"]
        if plan.go_trimpath:
            cmd.append("-trimpath")
        go_p = "4" if plan.go_packages == ["./..."] else "2"
        cmd.extend(["-p", go_p, "-parallel", "4", "-short", *plan.go_packages])
        env_extra: dict[str, str | None] = {
            "CGO_ENABLED": "0",
            **sqlitecore_env_override(plan.go_sqlitecore_path, plan.go_sqlitecore_source),
        }
        steps.append(CommandStep("test:go", cmd, env_extra))

    return steps


def format_step_env(env_extra: dict[str, str | None] | None) -> str:
    if not env_extra or "MYGO_NATIVE_SQLITECORE" not in env_extra:
        return ""
    value = env_extra["MYGO_NATIVE_SQLITECORE"]
    if value is None:
        return " (MYGO_NATIVE_SQLITECORE=<unset>)"
    return f" (MYGO_NATIVE_SQLITECORE={value})"


def print_plan(plan: VerificationPlan, test_steps: list[CommandStep]) -> None:
    print(f"branch: {plan.changes.branch}")
    print(f"base: {plan.changes.base_ref} ({plan.changes.base_sha[:8]})")
    print(f"changed ({len(plan.changes.all_files)}):")
    for rel in plan.changes.all_files:
        suffix = "" if rel in plan.changes.existing_files else " (deleted)"
        print(f"  - {rel}{suffix}")
    if plan.escalation_reasons:
        print(f"escalation: {', '.join(plan.escalation_reasons)}")
    if plan.go_packages:
        print(
            f"go-sqlitecore: {plan.go_sqlitecore_source}"
            + (f" ({plan.go_sqlitecore_path})" if plan.go_sqlitecore_path else "")
        )
    print("checks:")
    if not plan.checks:
        print("  (none)")
    for step in plan.checks:
        print(f"  - [{step.label}] {' '.join(step.cmd)}{format_step_env(step.env_extra)}")
    print("tests:")
    if not test_steps:
        print("  (none)")
    for step in test_steps:
        print(f"  - [{step.label}] {' '.join(step.cmd)}{format_step_env(step.env_extra)}")


def execute_step(step: CommandStep) -> tuple[CommandStep, int, float, str, str]:
    start = time.monotonic()
    proc = run_capture(step.cmd, step.env_extra)
    elapsed = time.monotonic() - start
    code = proc.returncode
    if code == 0 and step.fail_on_stdout and proc.stdout.strip():
        code = 1
    return step, code, elapsed, proc.stdout, proc.stderr


def run_phase(name: str, steps: list[CommandStep], parallel: bool) -> bool:
    if not steps:
        return True
    phase_start = time.monotonic()
    results: list[tuple[CommandStep, int, float, str, str]] = []
    if parallel and len(steps) > 1:
        max_workers = min(len(steps), 2)
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = [pool.submit(execute_step, step) for step in steps]
            for fut in as_completed(futures):
                results.append(fut.result())
    else:
        for step in steps:
            results.append(execute_step(step))

    order = {step.label: idx for idx, step in enumerate(steps)}
    results.sort(key=lambda item: order[item[0].label])

    ok = True
    print(f"== {name} ({time.monotonic() - phase_start:.2f}s) ==")
    for step, code, elapsed, stdout, stderr in results:
        status = "PASS" if code == 0 else f"FAIL({code})"
        print(f"  [{status}] {step.label} ({elapsed:.2f}s)")
        if code != 0:
            ok = False
            if stdout.strip():
                print(stdout.rstrip())
            if stderr.strip():
                print(stderr.rstrip(), file=sys.stderr)
    return ok


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Kurobako cross-platform incremental verifier")
    parser.add_argument("--base", help="explicit Git revision to diff against")
    parser.add_argument("--full", action="store_true", help="run full checks and test suites")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print matched changes and planned commands without running them",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")
    args = parse_args(sys.argv[1:] if argv is None else argv)
    total_start = time.monotonic()

    if args.full:
        branch_proc = run_capture(["git", "branch", "--show-current"])
        branch = branch_proc.stdout.strip() if branch_proc.returncode == 0 else "(detached)"
        head_sha = git_resolve_sha("HEAD") if git_rev_exists("HEAD") else "HEAD"
        changes = ChangeSet(
            base_ref="HEAD",
            base_sha=head_sha,
            branch=branch or "(detached)",
            all_files=[],
            uncommitted_files=set(),
            existing_files=set(),
        )
    else:
        changes = collect_changes(args.base)

    plan = build_plan(changes, force_full=args.full)
    test_steps = build_test_steps(plan)
    print_plan(plan, test_steps)

    if args.dry_run:
        return 0

    if not args.full and not changes.all_files:
        print("no changes detected; nothing to verify")
        return 0

    # 全量模式复用 package.json 权威 check 与生产可达性门禁，并串行执行检查与测试避免重任务争用
    full_check_env = (
        sqlitecore_env_override(plan.go_sqlitecore_path, plan.go_sqlitecore_source) or None
    )
    checks_to_run = (
        [
            CommandStep("check:full", ["bun", "run", "check"], full_check_env),
            CommandStep("check:reachability", ["bun", "run", "check:reachability"], full_check_env),
        ]
        if args.full
        else plan.checks
    )
    checks_ok = run_phase("checks", checks_to_run, parallel=not args.full)
    if not checks_ok:
        print(f"verify failed in checks ({time.monotonic() - total_start:.2f}s)", file=sys.stderr)
        return 1

    tests_ok = run_phase("tests", test_steps, parallel=False)
    if not tests_ok:
        print(f"verify failed in tests ({time.monotonic() - total_start:.2f}s)", file=sys.stderr)
        return 1

    print(f"verify passed ({time.monotonic() - total_start:.2f}s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
