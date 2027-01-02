#!/usr/bin/env python3
"""Kurobako 桌面无头 E2E 统一运行器（零第三方依赖）

单次构建调试二进制，并发调度 scripts/e2e/suites/ 下的 12 个领域套件及 single-instance 子入口
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor, as_completed
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass
import hashlib
import importlib
import io
import json
import multiprocessing
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import sys
import tempfile
import time
import traceback
from typing import Any


SCRIPTS_DIR = Path(__file__).resolve().parent
SUITES_DIR = SCRIPTS_DIR / "e2e" / "suites"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from e2e.harness import (
    SkipSuite,
    SuiteContext,
    available_capabilities,
    build_app,
    missing_capabilities,
    platform_binary_relpath,
    set_parent_death_signal,
    short_temp_dir,
)


SUITE_CATALOG: tuple[tuple[str, str], ...] = (
    ("app_lifecycle", "单实例锁、退出落盘屏障、托盘隐藏恢复、项目复制隔离与视口重启持久化"),
    ("canvas_authoring", "节点创建/命名/缩放/编组、聚合磁吸与拉线建连、@ 引用撤重、原生右键菜单与剪贴板覆盖"),
    ("media_playback", "图/视/音导入播放与 Wavesurfer、单活跃互斥、全局音量持久化、原生规格菜单与批量导出"),
    ("config_and_providers", "设置供应商落盘脱敏与双损坏只读保护态重载/重置备份恢复"),
    ("resource_library", "全局资源库与 SavedPrompt 跨项目复用、Blob 共享导出核对及末持有者物理清理"),
    ("generation_tasks", "生产装配全模态冒烟（含动态音色与流式停止 keep）、双进程强杀重启恢复与损坏挂起"),
    ("versions_and_viewer", "音频抽屉试听抢占、版本切版应用撤重、版本拖出独立节点、元数据跳过已删参考与重启持久化"),
    ("image_editing", "共用图片编辑视口 CORS 加载、裁剪/批注/局部重绘/3D 视角主闭环、建连回显与撤销重做"),
    ("video_editing", "视频抽帧、截取/淡入淡出/变速/合音/字幕中文折行/SAR 64:45 水印闭环、压力取消与重做栈保护及 860×560 布局"),
    ("a11y_and_motion", "Mutter RemoteDesktop 可信输入模态、Shift+F10 焦点归还与查看器亮暗帧防原生蓝环"),
    ("i18n", "en/en-XA 核心界面无漏翻与 3 规则物理审计、原生退出确认弹窗及语言热切换重启持久化"),
    ("agent_cli", "离线入口分流、WebView 活选区 Pull、无刷新协同生图、隐藏态在线不弹窗与退出唤醒退出码 3"),
)
SINGLE_INSTANCE = "single-instance"
BUILD_CACHE_ROOT = Path(tempfile.gettempdir()) / "kb-e2e-cache"
BUILD_CACHE_MAX_ENTRIES = 12
BUILD_CACHE_ACTIVE_WINDOW_S = 3600.0
BUILD_CACHE_SCHEMA_VERSION = 1
BUILD_CACHE_META_NAME = "cache-meta.json"
_FINGERPRINT_DIR_RE = re.compile(r"^[0-9a-f]{16}$")
_BUILD_ENV_KEYS = ("GOFLAGS", "MYGO_LDFLAGS", "MYGO_INSPECTOR")
_BUILD_INPUT_DIRS = ("src", "locales", "internal", "resources", "cmd")
_BUILD_INPUT_ROOT_FILES = (
    "go.mod",
    "go.sum",
    "mygo.config.ts",
    "package.json",
    "bun.lock",
    "index.html",
    "tsconfig.json",
    "vite.config.ts",
    "vite.config.mjs",
    "scripts/build.mjs",
    "scripts/windows/installer.nsh",
)
_is_pool_worker = False
_termination_signum: int | None = None


def _compute_build_fingerprint(project_root: Path) -> str:
    """对影响 mygo build 产物的源码、配置与环境变量计算稳定内容指纹（含未提交与未跟踪文件）"""
    h = hashlib.sha256()
    h.update(f"schema_version={BUILD_CACHE_SCHEMA_VERSION}\n".encode())
    h.update(f"platform={sys.platform}\n".encode())
    h.update(f"arch={platform.machine().lower()}\n".encode())
    for key in _BUILD_ENV_KEYS:
        h.update(f"env:{key}={os.environ.get(key, '')}\n".encode())
    rel_paths: list[Path] = []
    for name in _BUILD_INPUT_ROOT_FILES:
        candidate = project_root / name
        if candidate.is_file():
            rel_paths.append(candidate)
    for dirname in _BUILD_INPUT_DIRS:
        base = project_root / dirname
        if not base.is_dir():
            continue
        for root_str, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if d not in ("node_modules", "dist", "build", ".git", "__pycache__"))
            for fname in sorted(files):
                if fname.endswith("_test.go"):
                    continue
                rel_paths.append(Path(root_str) / fname)
    for path in sorted(set(rel_paths)):
        rel = path.relative_to(project_root).as_posix()
        h.update(rel.encode())
        h.update(b"\0")
        h.update(path.read_bytes())
        h.update(b"\0")
    return h.hexdigest()[:16]


def _prune_build_cache(keep_dir: Path) -> None:
    if not BUILD_CACHE_ROOT.is_dir():
        return
    now = time.time()
    keep_resolved = keep_dir.resolve()
    entries: list[tuple[float, Path]] = []
    for p in BUILD_CACHE_ROOT.iterdir():
        # 仅淘汰合法指纹缓存目录，避免误删活动 staging 目录或其他非缓存条目
        if not _FINGERPRINT_DIR_RE.fullmatch(p.name):
            continue
        try:
            if p.resolve() == keep_resolved:
                continue
            st = p.stat()
        except OSError:
            continue
        if not stat.S_ISDIR(st.st_mode):
            continue
        entries.append((st.st_mtime, p))
    entries.sort(key=lambda item: item[0], reverse=True)
    for mtime, stale in entries[BUILD_CACHE_MAX_ENTRIES - 1 :]:
        if now - mtime < BUILD_CACHE_ACTIVE_WINDOW_S:
            continue
        shutil.rmtree(stale, ignore_errors=True)


def _is_valid_build_cache(cache_dir: Path, cached_bin: Path, fingerprint: str) -> bool:
    meta_path = cache_dir / BUILD_CACHE_META_NAME
    if not cached_bin.is_file() or not meta_path.is_file():
        return False
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    version = meta.get("schema_version") if isinstance(meta, dict) else None
    return type(version) is int and version == BUILD_CACHE_SCHEMA_VERSION and meta.get("fingerprint") == fingerprint


def _build_or_reuse_cached_app(project_root: Path) -> Path:
    fingerprint = _compute_build_fingerprint(project_root)
    cache_dir = BUILD_CACHE_ROOT / fingerprint
    cached_bin = cache_dir / platform_binary_relpath()
    if _is_valid_build_cache(cache_dir, cached_bin, fingerprint):
        try:
            cache_dir.touch(exist_ok=True)
        except OSError:
            pass
        print(f"reusing cached debug desktop binary ({fingerprint}): {cached_bin}", flush=True)
        return cached_bin.resolve()

    staging_root = BUILD_CACHE_ROOT / ".staging"
    staging_root.mkdir(parents=True, exist_ok=True)
    staging = short_temp_dir("kb-e2e-stage-", base=staging_root)
    try:
        print(f"building debug desktop binary (CGO_ENABLED=0, cache={fingerprint})...", flush=True)
        staged_dir = Path(staging.name) / "build"
        build_app(staged_dir, root=project_root)
        (staged_dir / BUILD_CACHE_META_NAME).write_text(
            json.dumps({"schema_version": BUILD_CACHE_SCHEMA_VERSION, "fingerprint": fingerprint}) + "\n",
            encoding="utf-8",
        )
        # POSIX 下 os.replace 无法覆盖非空目录，缓存元数据失效时先移走旧目录再原子替换
        if cache_dir.exists() and not _is_valid_build_cache(cache_dir, cached_bin, fingerprint):
            stale_dir = Path(staging.name) / "stale"
            try:
                os.replace(cache_dir, stale_dir)
            except OSError:
                shutil.rmtree(cache_dir, ignore_errors=True)
        try:
            os.replace(staged_dir, cache_dir)
        except OSError:
            if not _is_valid_build_cache(cache_dir, cached_bin, fingerprint):
                shutil.copytree(staged_dir, cache_dir, dirs_exist_ok=True)
        _prune_build_cache(cache_dir)
        print(f"built and cached: {cached_bin}", flush=True)
        return cached_bin.resolve()
    finally:
        staging.cleanup()


@dataclass
class SuiteResult:
    name: str
    status: str  # "passed" | "failed" | "skipped"
    duration_s: float
    stdout: str
    stderr: str
    artifacts_dir: str | None
    screenshot_path: str | None
    skip_reason: str | None = None
    missing_capabilities: tuple[str, ...] = ()
    sub_skips: tuple[tuple[str, str, str], ...] = ()


def _suite_required_capabilities(name: str) -> tuple[str, ...]:
    mod = importlib.import_module(f"e2e.suites.{name}")
    raw = getattr(mod, "REQUIRED_CAPABILITIES", ())
    return tuple(str(cap) for cap in raw)


def discover_suites() -> list[tuple[str, str, bool]]:
    catalog = dict(SUITE_CATALOG)
    names = list(catalog)
    if SUITES_DIR.is_dir():
        for path in sorted(SUITES_DIR.glob("*.py")):
            if not path.stem.startswith("_") and path.stem not in catalog:
                names.append(path.stem)
    return [(n, catalog.get(n, "自定义领域套件"), (SUITES_DIR / f"{n}.py").is_file()) for n in names]


def resolve_selection(filters: list[str], discovered: list[tuple[str, str, bool]]) -> list[str]:
    available = {name for name, _desc, ok in discovered if ok}
    all_names = [name for name, _desc, _ok in discovered]
    if not filters:
        selected = [name for name in all_names if name in available]
        if not selected:
            raise SystemExit(f"未在 {SUITES_DIR} 发现可执行领域套件；使用 --list 查看规划清单")
        return selected

    selected: list[str] = []
    for token in filters:
        matches = [token] if token in all_names else [name for name in all_names if token in name]
        if not matches:
            raise SystemExit(f"未匹配任何套件：{token}（使用 --list 查看可用套件）")
        for match in matches:
            if match not in available:
                raise SystemExit(f"套件尚未落盘：{match}（缺失 {SUITES_DIR / (match + '.py')}）")
            if match not in selected:
                selected.append(match)
    return selected


def _screenshot_for(base: Path | None, suite_name: str, total: int) -> Path | None:
    if base is None:
        return None
    if total == 1 and not base.is_dir():
        return base
    if base.is_dir() or not base.suffix:
        return base / f"{suite_name}.png"
    return base.with_name(f"{base.stem}-{suite_name}{base.suffix}")


def _handle_sigterm(signum: int, _frame: object) -> None:
    # 屏蔽后续 SIGTERM 防止进程组广播或父进程转发打断 finally 回收
    global _termination_signum
    _termination_signum = signum
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    raise SystemExit(128 + signum)


def _install_sigterm_handler() -> None:
    signal.signal(signal.SIGTERM, _handle_sigterm)


def _detach_tty_stdin() -> None:
    # timeout 在 PTY 下会创建后台进程组，剥离 tty 标准输入以防子进程读 fd 0 触发 SIGTTIN 冻结整组
    try:
        if not os.isatty(0):
            return
        devnull = os.open(os.devnull, os.O_RDONLY)
        try:
            os.dup2(devnull, 0)
        finally:
            os.close(devnull)
    except OSError:
        pass


def _init_suite_worker(parent_pid: int) -> None:
    global _is_pool_worker
    _is_pool_worker = True
    _install_sigterm_handler()
    set_parent_death_signal(parent_pid, signal.SIGTERM)


def _terminate_children(children: list[Any], timeout: float = 10.0) -> None:
    alive = [proc for proc in children if proc.is_alive()]
    if not alive:
        return
    for proc in alive:
        proc.terminate()
    deadline = time.monotonic() + timeout
    for proc in alive:
        proc.join(timeout=max(0.0, deadline - time.monotonic()))
    for proc in alive:
        if proc.is_alive():
            proc.kill()
            proc.join(timeout=1.0)


def _run_suite_worker(
    name: str, app_path: str, temp_root: str | None, artifacts_dir: str | None, screenshot: str | None, scene_dir: str | None
) -> SuiteResult:
    if _is_pool_worker and _termination_signum is not None:
        os._exit(128 + _termination_signum)
    if str(SCRIPTS_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPTS_DIR))
    out_buf, err_buf, started = io.StringIO(), io.StringIO(), time.monotonic()
    ctx = SuiteContext(
        app=Path(app_path),
        suite_name=name,
        temp_root=Path(temp_root) if temp_root else None,
        artifacts_dir=Path(artifacts_dir) if artifacts_dir else None,
        screenshot_path=Path(screenshot) if screenshot else None,
        scene_dir=Path(scene_dir) if scene_dir else None,
    )
    try:
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            mod = importlib.import_module(f"e2e.suites.{name}")
            required = tuple(str(cap) for cap in getattr(mod, "REQUIRED_CAPABILITIES", ()))
            if missing := missing_capabilities(required):
                reason = f"missing platform capabilities: {', '.join(missing)}"
                return SuiteResult(
                    name,
                    "skipped",
                    time.monotonic() - started,
                    out_buf.getvalue(),
                    err_buf.getvalue(),
                    artifacts_dir,
                    screenshot,
                    skip_reason=reason,
                    missing_capabilities=missing,
                )
            entry = getattr(mod, "run", None)
            if not callable(entry):
                raise RuntimeError(f"e2e.suites.{name} missing callable run(ctx)")
            entry(ctx)
        sub_skips = tuple((s.check, s.capability, s.reason) for s in ctx.sub_skips)
        return SuiteResult(
            name,
            "passed",
            time.monotonic() - started,
            out_buf.getvalue(),
            err_buf.getvalue(),
            artifacts_dir,
            screenshot,
            sub_skips=sub_skips,
        )
    except SkipSuite as skipped:
        sub_skips = tuple((s.check, s.capability, s.reason) for s in ctx.sub_skips)
        return SuiteResult(
            name,
            "skipped",
            time.monotonic() - started,
            out_buf.getvalue(),
            err_buf.getvalue(),
            artifacts_dir,
            screenshot,
            skip_reason=skipped.reason,
            missing_capabilities=skipped.missing,
            sub_skips=sub_skips,
        )
    except (KeyboardInterrupt, SystemExit) as cause:
        if _is_pool_worker:
            # CPython ProcessPoolExecutor 的 worker 循环会捕获任务抛出的 SystemExit 并继续取下一项任务
            code = cause.code if isinstance(cause, SystemExit) and isinstance(cause.code, int) else 130
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(code)
        raise
    except Exception:
        sub_skips = tuple((s.check, s.capability, s.reason) for s in ctx.sub_skips)
        return SuiteResult(
            name,
            "failed",
            time.monotonic() - started,
            out_buf.getvalue(),
            err_buf.getvalue() + traceback.format_exc(),
            artifacts_dir,
            screenshot,
            sub_skips=sub_skips,
        )


def _run_single_instance(app: Path, temp_root: Path | None, artifacts_dir: Path | None, screenshot: Path | None) -> int:
    suite_file = SUITES_DIR / "app_lifecycle.py"
    if not suite_file.is_file():
        raise SystemExit(f"single-instance 依赖套件尚未落盘：{suite_file}")
    mod = importlib.import_module("e2e.suites.app_lifecycle")
    entry = getattr(mod, "run_single_instance", None)
    if not callable(entry):
        raise SystemExit("e2e.suites.app_lifecycle 缺少 run_single_instance(ctx) 入口")
    scene = Path(d) if (d := os.environ.get("KUROBAKO_SCENE_DIR")) else None
    entry(SuiteContext(app=app, suite_name=SINGLE_INSTANCE, temp_root=temp_root, artifacts_dir=artifacts_dir, screenshot_path=screenshot, scene_dir=scene))
    return 0


def _print_list(discovered: list[tuple[str, str, bool]]) -> None:
    avail = sorted(available_capabilities())
    print(f"当前平台：{sys.platform}（可用能力：{', '.join(avail) if avail else '无平台专属能力'}）")
    print("领域套件（scripts/e2e/suites/）：")
    for name, desc, ok in discovered:
        caps = _suite_required_capabilities(name) if ok else ()
        missing = missing_capabilities(caps) if ok else ()
        state = "pending" if not ok else ("skip" if missing else "ready")
        cap_note = f" [requires: {', '.join(caps)}]" if caps else " [cross-platform]"
        print(f"  {name:<22} [{state:<7}]{cap_note} {desc}")
    si_ok = (SUITES_DIR / "app_lifecycle.py").is_file()
    print(f"\n独立子入口：\n  {SINGLE_INSTANCE:<22} [{'ready' if si_ok else 'pending':<7}] 单实例锁与退出落盘屏障（供 main_linux_test.go 调用，兼容 --app 与 --temp-root）")


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    default_jobs = max(1, min(3, os.cpu_count() or 1)) if sys.platform.startswith("linux") else 1
    parser = argparse.ArgumentParser(description="运行 Kurobako 桌面端 E2E 领域套件（Linux 无头隔离 / macOS & Windows 跨平台桌面）")
    parser.add_argument("targets", nargs="*", help="套件名/子串过滤，或 single-instance [app]")
    parser.add_argument("--app", default=None, help="复用已构建的调试二进制（未传时按源码指纹缓存单次 mygo build）")
    parser.add_argument("--no-cache", action="store_true", help="忽略本地源码指纹构建缓存，强制重新构建")
    parser.add_argument("--jobs", type=int, default=default_jobs, help=f"并发进程数（默认 {default_jobs}）")
    parser.add_argument("--list", action="store_true", help="列出全部领域套件、平台能力要求与独立子入口")
    parser.add_argument("--artifacts-dir", default=None, help="统一产物与场景截图目录")
    parser.add_argument("--screenshot", default=None, help="最终验收截图路径")
    parser.add_argument("--temp-root", default=None, help="隔离临时目录根路径（默认短临时目录）")
    skip_group = parser.add_mutually_exclusive_group()
    skip_group.add_argument(
        "--strict-skips",
        dest="strict_skips",
        action="store_true",
        default=sys.platform.startswith("linux"),
        help="将任何 SKIPPED 套件或子项视为失败（Linux 默认开启，防止静默遗漏）",
    )
    skip_group.add_argument(
        "--allow-skips",
        dest="strict_skips",
        action="store_false",
        help="允许因显式声明的平台能力缺失而 SKIPPED（macOS / Windows 默认开启，仍强制打印完整跳过清单）",
    )
    args = parser.parse_args(argv)
    if args.jobs < 1:
        parser.error("--jobs 必须大于等于 1")
    return args


def main(argv: list[str] | None = None) -> int:
    _install_sigterm_handler()
    _detach_tty_stdin()
    args = _parse_args(argv)
    discovered = discover_suites()
    if args.list:
        _print_list(discovered)
        return 0

    is_single = bool(args.targets and args.targets[0] == SINGLE_INSTANCE)
    positional_app: str | None = None
    if is_single:
        rest = args.targets[1:]
        if len(rest) > 1 or (len(rest) == 1 and args.app):
            raise SystemExit("single-instance 仅接受单一二进制路径（通过 --app 或位置参数）")
        positional_app = rest[0] if rest else None
        selected: list[str] = []
    else:
        selected = resolve_selection(args.targets, discovered)

    raw_app = args.app or positional_app
    temp_root = Path(args.temp_root).resolve() if args.temp_root else None
    artifacts_root = Path(args.artifacts_dir).resolve() if args.artifacts_dir else None
    screenshot_base = Path(args.screenshot).resolve() if args.screenshot else None
    scene_dir = os.environ.get("KUROBAKO_SCENE_DIR")

    build_temp = None
    try:
        if raw_app:
            app = Path(raw_app).resolve()
            if not app.is_file():
                raise SystemExit(f"app does not exist: {app}")
        elif args.no_cache:
            build_temp = short_temp_dir("kb-e2e-build-")
            print("building debug desktop binary (CGO_ENABLED=0, --no-cache)...", flush=True)
            app = build_app(Path(build_temp.name) / "build")
            print(f"built: {app}", flush=True)
        else:
            app = _build_or_reuse_cached_app(SCRIPTS_DIR.parent)

        if is_single:
            return _run_single_instance(app, temp_root, artifacts_root, screenshot_base)

        started, results = time.monotonic(), {}
        workers = min(args.jobs, len(selected))

        def job_args(name: str) -> tuple[str, str, str | None, str | None, str | None, str | None]:
            art = str(artifacts_root / name) if artifacts_root else None
            shot = _screenshot_for(screenshot_base, name, len(selected))
            return (name, str(app), str(temp_root) if temp_root else None, art, str(shot) if shot else None, scene_dir)

        def print_suite_status(res: SuiteResult) -> None:
            tag = {"passed": "PASS", "failed": "FAIL", "skipped": "SKIP"}[res.status]
            suffix = f" — {res.skip_reason}" if res.status == "skipped" and res.skip_reason else ""
            if res.sub_skips:
                suffix += f" ({len(res.sub_skips)} sub-check skipped)"
            print(f"[{tag}] {res.name} ({res.duration_s:.1f}s){suffix}", flush=True)

        if workers == 1:
            for name in selected:
                res = _run_suite_worker(*job_args(name))
                results[name] = res
                print_suite_status(res)
        else:
            # 优先读取进程亲和核数，确保 taskset/cpuset 限制下也能触发低核并发降级
            available_cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 2)
            if workers >= 2 and available_cpus <= workers * 2:
                # 低核并发时避免各无头会话默认拉起 2 个 llvmpipe 线程导致 CPU 过载
                os.environ.setdefault("LP_NUM_THREADS", "1")
            mp_ctx = multiprocessing.get_context("spawn")
            pool = ProcessPoolExecutor(
                max_workers=workers,
                mp_context=mp_ctx,
                initializer=_init_suite_worker,
                initargs=(os.getpid(),),
            )
            interrupted = False
            try:
                futs = {pool.submit(_run_suite_worker, *job_args(n)): n for n in selected}
                for fut in as_completed(futs):
                    res = fut.result()
                    results[res.name] = res
                    print_suite_status(res)
            except (KeyboardInterrupt, SystemExit):
                interrupted = True
                _terminate_children(mp_ctx.active_children(), timeout=10.0)
                raise
            finally:
                pool.shutdown(wait=not interrupted, cancel_futures=interrupted)

        passed = [results[n] for n in selected if results[n].status == "passed"]
        failed = [results[n] for n in selected if results[n].status == "failed"]
        skipped = [results[n] for n in selected if results[n].status == "skipped"]
        sub_skips = [
            (results[n].name, check, cap, reason)
            for n in selected
            for (check, cap, reason) in results[n].sub_skips
        ]
        print(
            f"\nE2E summary: {len(passed)} passed, {len(failed)} failed, {len(skipped)} skipped"
            + (f" (+{len(sub_skips)} skipped sub-checks)" if sub_skips else "")
            + f" in {time.monotonic() - started:.1f}s"
        )
        if artifacts_root:
            print(f"artifacts: {artifacts_root}")
        if skipped or sub_skips:
            print("\nSkipped items (explicit platform capability audit):")
            for res in skipped:
                print(f"  - suite {res.name}: {res.skip_reason}")
            for suite_name, check, cap, reason in sub_skips:
                print(f"  - check {suite_name}.{check}: missing {cap} ({reason})")
        for res in failed:
            print(f"\n===== FAIL: {res.name} ({res.duration_s:.1f}s) =====", file=sys.stderr)
            if res.artifacts_dir:
                print(f"artifacts: {res.artifacts_dir}", file=sys.stderr)
            if res.screenshot_path:
                print(f"screenshot: {res.screenshot_path}", file=sys.stderr)
            if res.stdout:
                print("--- stdout ---\n" + res.stdout, file=sys.stderr, end="" if res.stdout.endswith("\n") else "\n")
            if res.stderr:
                print("--- stderr ---\n" + res.stderr, file=sys.stderr, end="" if res.stderr.endswith("\n") else "\n")
        if failed:
            return 1
        if args.strict_skips and (skipped or sub_skips):
            print(
                "\nE2E strict-skips gate failed: unexpected skipped suites/checks on this platform "
                "(pass --allow-skips only when intentionally running a partial subset)",
                file=sys.stderr,
            )
            return 1
        return 0
    finally:
        if build_temp is not None:
            build_temp.cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
