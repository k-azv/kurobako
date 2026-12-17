#!/usr/bin/env python3
"""安全清空本机开发期 Kurobako 受管用户数据（仅 Linux，防 symlink/挂载穿透与实例竞态）"""

from __future__ import annotations

import argparse
import ctypes
import errno
import fcntl
import os
from pathlib import Path
import platform
import stat
import sys

APP_NAME = "Kurobako"
LOCK_FILE_NAME = "kurobako.lock"

# Linux openat2(2) 在常见 64/32 位架构上的统一系统调用号与解析标志
SYS_OPENAT2 = 437
OPENAT2_SUPPORTED_MACHINES = {"x86_64", "amd64", "aarch64", "arm64", "riscv64", "armv7l", "armv8l"}
AT_FDCWD = -100
RESOLVE_NO_XDEV = 0x01
RESOLVE_NO_SYMLINKS = 0x04

MANAGED_EXACT_FILES = frozenset(
    {
        "kurobako.db",
        "kurobako.db-wal",
        "kurobako.db-shm",
        "kurobako.db-journal",
        "providers.json",
        "providers.json.bak",
        "provider_options.json",
        "provider_cache.json",
        "models_dev_cache.json",
        "provider_uploads_cache.json",
    }
)
MANAGED_FILE_PREFIXES = (
    "providers.json.corrupt.",
    ".providers.json.tmp-",
    ".provider_options.json.tmp-",
    ".provider_cache.json.tmp-",
    ".models_dev_cache.json.tmp-",
    ".provider_uploads_cache.json.tmp-",
)
MANAGED_DIRS = frozenset({"media"})


class _OpenHow(ctypes.Structure):
    _fields_ = [
        ("flags", ctypes.c_uint64),
        ("mode", ctypes.c_uint64),
        ("resolve", ctypes.c_uint64),
    ]


_LIBC = ctypes.CDLL(None, use_errno=True) if sys.platform == "linux" else None


def openat2(dir_fd: int, path: str, flags: int, resolve: int, mode: int = 0) -> int:
    """调用 Linux openat2(2)，在内核层强制拒绝符号链接与跨挂载点解析"""
    assert _LIBC is not None
    how = _OpenHow(flags=flags, mode=mode, resolve=resolve)
    encoded = os.fsencode(path)
    fd = _LIBC.syscall(SYS_OPENAT2, dir_fd, encoded, ctypes.byref(how), ctypes.sizeof(how))
    if fd < 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), path)
    return int(fd)


def resolve_config_root() -> str:
    """严格对齐 Go os.UserConfigDir() 在 Linux 上的行为，并拒绝危险配置根"""
    home_raw = os.environ.get("HOME", "")
    home = os.path.normpath(home_raw) if home_raw and os.path.isabs(home_raw) else ""

    xdg_raw = os.environ.get("XDG_CONFIG_HOME", "")
    if xdg_raw:
        if not os.path.isabs(xdg_raw):
            raise RuntimeError(
                f"XDG_CONFIG_HOME 不是绝对路径（与 Go os.UserConfigDir 一致拒绝执行）: {xdg_raw}"
            )
        config_root = os.path.normpath(xdg_raw)
    else:
        if not home:
            raise RuntimeError("环境变量 HOME 未设置或不是绝对路径")
        config_root = os.path.normpath(os.path.join(home, ".config"))

    repo_root = os.path.normpath(str(Path(__file__).resolve().parent.parent))
    forbidden_roots = {"/", repo_root}
    if home:
        forbidden_roots.add(home)

    if config_root in forbidden_roots:
        raise RuntimeError(f"拒绝使用受保护路径作为配置根目录: {config_root}")

    target_literal = os.path.normpath(os.path.join(config_root, APP_NAME))
    repo_path = Path(repo_root)
    target_path = Path(target_literal)
    if target_path == repo_path or repo_path in target_path.parents or target_path in repo_path.parents:
        raise RuntimeError(f"拒绝清理仓库目录或其祖先路径: {target_literal}")

    return config_root


def open_verified_data_dir(config_root: str) -> tuple[int | None, str]:
    """逐级以 openat2 打开配置根与 Kurobako 目录，拒绝 symlink 与跨挂载重定向"""
    target_display = os.path.join(config_root, APP_NAME)
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC

    try:
        root_fd = openat2(AT_FDCWD, config_root, dir_flags, RESOLVE_NO_SYMLINKS)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None, target_display
        if exc.errno == errno.ELOOP:
            raise RuntimeError(f"配置根目录或其父路径包含符号链接，拒绝清理: {config_root}") from exc
        raise RuntimeError(f"打开配置根目录失败 ({config_root}): {exc.strerror}") from exc

    try:
        try:
            data_fd = openat2(
                root_fd, APP_NAME, dir_flags, RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV
            )
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None, target_display
            if exc.errno == errno.ELOOP:
                raise RuntimeError(f"数据目录是符号链接，拒绝清理: {target_display}") from exc
            if exc.errno == errno.EXDEV:
                raise RuntimeError(f"数据目录是独立挂载点/绑定挂载，拒绝清理: {target_display}") from exc
            if exc.errno == errno.ENOTDIR:
                raise RuntimeError(f"数据目录路径不是普通目录，拒绝清理: {target_display}") from exc
            raise RuntimeError(f"打开数据目录失败 ({target_display}): {exc.strerror}") from exc
    finally:
        os.close(root_fd)

    return data_fd, target_display


def acquire_instance_lock(data_fd: int) -> int:
    """相对于已验证目录句柄安全打开/创建 kurobako.lock 并加非阻塞排他锁"""
    flags = os.O_CREAT | os.O_RDWR | os.O_CLOEXEC
    try:
        lock_fd = openat2(
            data_fd, LOCK_FILE_NAME, flags, RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV, mode=0o600
        )
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise RuntimeError(f"{LOCK_FILE_NAME} 是符号链接，拒绝加锁清理") from exc
        if exc.errno == errno.EXDEV:
            raise RuntimeError(f"{LOCK_FILE_NAME} 跨挂载边界，拒绝加锁清理") from exc
        raise RuntimeError(f"打开锁文件 {LOCK_FILE_NAME} 失败: {exc.strerror}") from exc

    try:
        st = os.fstat(lock_fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"{LOCK_FILE_NAME} 不是常规文件，拒绝加锁清理")
        if st.st_nlink != 1:
            raise RuntimeError(f"{LOCK_FILE_NAME} 硬链接数异常 ({st.st_nlink})，拒绝加锁清理")
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                raise RuntimeError(
                    f"检测到 Kurobako 正在运行（{LOCK_FILE_NAME} 被占用），请先退出应用后再清理"
                ) from exc
            raise RuntimeError(f"对 {LOCK_FILE_NAME} 加锁失败: {exc.strerror}") from exc
        return lock_fd
    except Exception:
        os.close(lock_fd)
        raise


def classify_entry(name: str) -> str:
    """区分白名单受管条目、单实例锁与非受管条目"""
    if name == LOCK_FILE_NAME:
        return "lock"
    if name in MANAGED_DIRS:
        return "managed_dir"
    if name in MANAGED_EXACT_FILES or name.startswith(MANAGED_FILE_PREFIXES):
        return "managed_file"
    return "unmanaged"


def remove_managed_dir_tree(parent_fd: int, dir_name: str, rel_display: str) -> None:
    """基于 dir_fd + openat2 安全递归删除受管子目录，严禁跟随符号链接或跨挂载点"""
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
    try:
        child_fd = openat2(parent_fd, dir_name, dir_flags, RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            # 顶层受管目录本身被替换成符号链接时仅删链接，不跟随
            os.unlink(dir_name, dir_fd=parent_fd)
            return
        if exc.errno == errno.EXDEV:
            raise RuntimeError(f"拒绝进入跨挂载点目录: {rel_display}") from exc
        raise RuntimeError(f"打开受管目录失败 ({rel_display}): {exc.strerror}") from exc

    try:
        for child_name in sorted(os.listdir(child_fd)):
            child_rel = f"{rel_display}/{child_name}"
            child_stat = os.lstat(child_name, dir_fd=child_fd)
            if stat.S_ISDIR(child_stat.st_mode):
                remove_managed_dir_tree(child_fd, child_name, child_rel)
            else:
                os.unlink(child_name, dir_fd=child_fd)
    finally:
        os.close(child_fd)

    os.rmdir(dir_name, dir_fd=parent_fd)


def remove_managed_entry(data_fd: int, name: str, category: str) -> None:
    st = os.lstat(name, dir_fd=data_fd)
    if stat.S_ISLNK(st.st_mode):
        os.unlink(name, dir_fd=data_fd)
        return
    if stat.S_ISDIR(st.st_mode):
        if category != "managed_dir":
            raise RuntimeError(f"预期为受管文件但实际是目录，拒绝删除: {name}")
        remove_managed_dir_tree(data_fd, name, name)
        return
    os.unlink(name, dir_fd=data_fd)


def main(argv: list[str]) -> int:
    if sys.platform != "linux":
        raise RuntimeError(
            f"当前脚本仅支持 Linux（依赖 openat2 与 POSIX flock，当前平台: {sys.platform}）"
        )
    machine = platform.machine().lower()
    if machine not in OPENAT2_SUPPORTED_MACHINES:
        raise RuntimeError(f"未验证 openat2 系统调用号的 CPU 架构，拒绝执行: {machine}")

    parser = argparse.ArgumentParser(
        description="安全清空本机开发期 Kurobako 受管用户数据（仅 Linux，保留锁文件、根目录与非受管文件）"
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="仅预览将清理的受管条目与将保留的条目，不实际删除或创建锁文件",
    )
    args = parser.parse_args(argv)

    config_root = resolve_config_root()
    data_fd, target_display = open_verified_data_dir(config_root)
    if data_fd is None:
        print(f"数据目录不存在，无需清理: {target_display}")
        return 0

    lock_fd: int | None = None
    try:
        if not args.dry_run:
            lock_fd = acquire_instance_lock(data_fd)

        entries = sorted(os.listdir(data_fd))
        managed: list[tuple[str, str]] = []
        skipped: list[str] = []
        for name in entries:
            category = classify_entry(name)
            if category in ("managed_file", "managed_dir"):
                managed.append((name, category))
            elif category == "unmanaged":
                skipped.append(name)

        print(f"目标目录: {target_display}")
        if not managed:
            print("没有需要清理的 Kurobako 受管条目")
        else:
            print("待清理的受管条目:")
            for name, category in managed:
                suffix = "/" if category == "managed_dir" else ""
                print(f"  - {name}{suffix}")
        if skipped:
            print("将原样保留的非受管条目:")
            for name in skipped:
                print(f"  - {name}")

        if args.dry_run:
            print("[dry-run] 未执行删除（kurobako.lock 与数据根目录亦始终保留）")
            return 0

        failures: list[str] = []
        removed: list[str] = []
        for name, category in managed:
            try:
                remove_managed_entry(data_fd, name, category)
                removed.append(name)
            except (OSError, RuntimeError) as exc:
                failures.append(f"{name}: {exc}")

        if failures:
            print(f"部分条目清理失败（已清理 {len(removed)} 项，失败 {len(failures)} 项）:", file=sys.stderr)
            for item in failures:
                print(f"  ! {item}", file=sys.stderr)
            return 1

        print(
            f"已完成清理（移除 {len(removed)} 项受管条目，保留 {LOCK_FILE_NAME}、数据根目录"
            + (f"及 {len(skipped)} 项非受管条目" if skipped else "")
            + "）"
        )
        return 0
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)
        os.close(data_fd)


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except RuntimeError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        raise SystemExit(1)
