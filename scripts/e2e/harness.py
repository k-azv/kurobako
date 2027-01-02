#!/usr/bin/env python3
"""桌面端 E2E 隔离环境、平台能力声明、Automation 客户端与进程生命周期管理

Linux 下仅允许隔离会话总线、SNI Watcher、PipeWire 虚拟音频与无头 mutter，严禁连接宿主桌面；
macOS / Windows 下在隔离临时数据目录中直接运行于当前桌面会话（面向专用 CI runner）
"""

from __future__ import annotations

import base64
from contextlib import contextmanager
import ctypes
from dataclasses import dataclass, field
import errno
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable, Iterable


UNIX_SOCKET_PATH_MAX = 108
NULL_SINK_NAME = "kurobako-e2e-null"

# 显式平台能力标签：用于集中声明套件/子用例依赖并在运行器中强制汇报 SKIPPED
CAP_TRUSTED_INPUT = "trusted_input"
CAP_LINUX_TRAY = "linux_tray"
CAP_WAYLAND_CLIPBOARD = "wayland_clipboard"
CAP_FONTCONFIG = "fontconfig"
CAP_POSIX_PERMS = "posix_perms"

ALL_CAPABILITIES: frozenset[str] = frozenset(
    {
        CAP_TRUSTED_INPUT,
        CAP_LINUX_TRAY,
        CAP_WAYLAND_CLIPBOARD,
        CAP_FONTCONFIG,
        CAP_POSIX_PERMS,
    }
)


def available_capabilities() -> frozenset[str]:
    if sys.platform.startswith("linux"):
        return ALL_CAPABILITIES
    if sys.platform == "darwin":
        return frozenset({CAP_POSIX_PERMS})
    return frozenset()


def missing_capabilities(required: Iterable[str]) -> tuple[str, ...]:
    avail = available_capabilities()
    return tuple(cap for cap in required if cap not in avail)


class SkipSuite(Exception):
    """由套件主动抛出，通知运行器按显式原因记为 SKIPPED"""

    def __init__(self, reason: str, *, missing: tuple[str, ...] = ()) -> None:
        super().__init__(reason)
        self.reason = reason
        self.missing = missing


@dataclass(frozen=True)
class SubSkip:
    check: str
    capability: str
    reason: str


def platform_go_os_arch() -> tuple[str, str]:
    if sys.platform.startswith("linux"):
        goos = "linux"
    elif sys.platform == "darwin":
        goos = "darwin"
    elif sys.platform == "win32":
        goos = "windows"
    else:
        raise RuntimeError(f"unsupported platform: {sys.platform}")
    arch = {
        "x86_64": "amd64",
        "amd64": "amd64",
        "aarch64": "arm64",
        "arm64": "arm64",
    }.get(platform.machine().lower())
    if not arch:
        raise RuntimeError(f"unsupported architecture: {platform.machine()}")
    return goos, arch


def platform_binary_relpath() -> Path:
    goos, arch = platform_go_os_arch()
    target = f"{goos}-{arch}"
    if goos == "darwin":
        return Path(target) / "Kurobako.app" / "Contents" / "MacOS" / "Kurobako"
    if goos == "windows":
        return Path(target) / "Kurobako.exe"
    return Path(target) / "kurobako"


def _resolve_mygo_cli(project_root: Path) -> list[str]:
    bin_dir = project_root / "node_modules" / ".bin"
    names = ("mygo.exe", "mygo.cmd", "mygo") if os.name == "nt" else ("mygo",)
    for name in names:
        candidate = bin_dir / name
        if candidate.is_file():
            return [str(candidate)]
    if found := shutil.which("mygo"):
        return [found]
    return ["go", "tool", "mygo"]

PIPEWIRE_CONFIG = f"""
context.properties = {{ core.daemon = true, core.name = pipewire-0, default.clock.rate = 48000, default.clock.quantum = 1024 }}
context.spa-libs = {{ audio.convert.* = audioconvert/libspa-audioconvert, support.* = support/libspa-support }}
context.modules = [
  {{ name = libpipewire-module-protocol-native }} {{ name = libpipewire-module-client-node }}
  {{ name = libpipewire-module-adapter }} {{ name = libpipewire-module-access }}
  {{ name = libpipewire-module-metadata }} {{ name = libpipewire-module-session-manager }}
  {{ name = libpipewire-module-link-factory }}
]
context.objects = [
  {{ factory = adapter
    args = {{ factory.name = support.null-audio-sink, node.name = {NULL_SINK_NAME}, node.description = "Kurobako E2E Null", media.class = "Audio/Sink", audio.position = [ FL FR ], monitor.channel-volumes = true, priority.session = 1000 }}
  }}
]
""".lstrip()

PIPEWIRE_PULSE_CONFIG = """
context.properties = {}
context.spa-libs = { audio.convert.* = audioconvert/libspa-audioconvert, support.* = support/libspa-support }
context.modules = [
  { name = libpipewire-module-protocol-native } { name = libpipewire-module-client-node }
  { name = libpipewire-module-adapter } { name = libpipewire-module-metadata }
  { name = libpipewire-module-protocol-pulse }
]
pulse.properties = { server.address = [ "unix:native" ] }
""".lstrip()


def require_short_unix_socket(path: str | Path) -> str | Path:
    if len(os.fsencode(str(path))) + 1 > UNIX_SOCKET_PATH_MAX:
        raise RuntimeError(f"Unix socket path is too long: {path}")
    return path


def short_temp_dir(prefix: str = "kb-e2e-", base: str | Path | None = None) -> tempfile.TemporaryDirectory[str]:
    # 默认建在短路径下，避免宿主长 TMPDIR 突破 108 字节 sockaddr_un 上限
    if base is not None:
        resolved: str | None = str(base)
    elif os.name == "nt":
        resolved = None
        for cand in (os.environ.get("RUNNER_TEMP"), r"C:\Temp"):
            if cand and len(cand) <= 40:
                Path(cand).mkdir(parents=True, exist_ok=True)
                resolved = cand
                break
    else:
        resolved = "/tmp" if Path("/tmp").is_dir() else None
    return tempfile.TemporaryDirectory(dir=resolved, prefix=prefix)


def _resolve_build_cmd(project_root: Path) -> list[str]:
    build_script = project_root / "scripts" / "build.mjs"
    if bun := shutil.which("bun"):
        return [bun, str(build_script)]
    return [*_resolve_mygo_cli(project_root), "build"]


def build_app(output_dir: Path, root: Path | None = None) -> Path:
    project_root = (root or Path(__file__).resolve().parent.parent.parent).resolve()
    # 剥离父进程注入的 MYGO_NATIVE_SQLITECORE，防止绕过打包产物的原生 SQLite 动态库完整性校验
    env = os.environ.copy()
    env.pop("MYGO_NATIVE_SQLITECORE", None)
    env["CGO_ENABLED"] = "0"
    subprocess.run(
        [*_resolve_build_cmd(project_root), "-debug", "-skip-installer", "-skip-dmg", "-o", str(output_dir)],
        cwd=project_root,
        env=env,
        check=True,
    )
    binary = output_dir / platform_binary_relpath()
    if not binary.is_file():
        raise RuntimeError(f"desktop build did not produce binary: {binary}")
    goos, arch = platform_go_os_arch()
    if goos == "windows":
        companion = output_dir / f"{goos}-{arch}" / "bin" / "kurobako.exe"
        if not companion.is_file():
            raise RuntimeError(f"windows build did not produce companion CLI binary: {companion}")
    return binary.resolve()


@dataclass
class SuiteContext:
    """运行器传入各领域套件的上下文，统一管理二进制路径、产物目录与显式跳过记录"""

    app: Path
    suite_name: str
    temp_root: Path | None = None
    artifacts_dir: Path | None = None
    screenshot_path: Path | None = None
    scene_dir: Path | None = None
    extra_env: dict[str, str] = field(default_factory=dict)
    capabilities: frozenset[str] = field(default_factory=available_capabilities)
    sub_skips: list[SubSkip] = field(default_factory=list)

    def has_capability(self, capability: str) -> bool:
        return capability in self.capabilities

    def record_skip(self, check: str, capability: str, reason: str) -> None:
        self.sub_skips.append(SubSkip(check=check, capability=capability, reason=reason))
        print(f"[SKIP-CHECK] {self.suite_name}.{check}: missing {capability} ({reason})", flush=True)

    def make_temp_dir(self, prefix: str | None = None) -> tempfile.TemporaryDirectory[str]:
        return short_temp_dir(prefix or f"kb-{self.suite_name[:8]}-", base=self.temp_root)

    def capture_scene(self, automation: Automation, name: str, *, window: int | None = None) -> Path | None:
        return capture_scene(automation, name, window=window, artifacts_dir=self.scene_dir or self.artifacts_dir)

    def capture_visual(self, automation: Automation, name: str, *, window: int | None = None) -> Path | None:
        """按 KUROBAKO_E2E_SCREENSHOT_DIR 输出独立视觉盲审截图，未设置时零开销跳过"""
        target = os.environ.get("KUROBAKO_E2E_SCREENSHOT_DIR")
        if not target:
            return None
        path = capture_window(automation, Path(target) / name, window=window)
        print(f"visual: {path.resolve()}")
        return path

    def capture_screenshot(self, automation: Automation, name: str | None = None, *, window: int | None = None) -> Path | None:
        if name is not None:
            return capture_window(automation, self.artifacts_dir / name, window=window) if self.artifacts_dir else None
        if self.screenshot_path is not None:
            return capture_window(automation, self.screenshot_path, window=window)
        return capture_window(automation, self.artifacts_dir / f"{self.suite_name}.png", window=window) if self.artifacts_dir else None


def open_unix_socket() -> Any:
    if hasattr(socket, "AF_UNIX"):
        return socket.socket(socket.AF_UNIX)
    from .win_unix_socket import WinUnixSocket

    return WinUnixSocket()


class Automation:
    """MyGo MYGO_AUTOMATION Unix domain socket JSON-line 客户端"""

    def __init__(self, socket_path: str | Path, window: int, deadline: float | None = None):
        self.socket_path, self.window, self.next_id = str(socket_path), window, 0
        self.recv_buffer = bytearray()
        self.sock: Any = open_unix_socket()
        try:
            self._apply_deadline(deadline)
            self.sock.connect(self.socket_path)
        except BaseException:
            self.close()
            raise

    def __enter__(self) -> Automation:
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def call(self, method: str, params: dict[str, Any] | None = None, deadline: float | None = None) -> Any:
        self.next_id += 1
        req: dict[str, Any] = {"id": self.next_id, "method": method}
        if params is not None:
            req["params"] = params
        payload, phase = (json.dumps(req) + "\n").encode(), "send"
        try:
            self._send_all(payload, deadline)
            phase = "receive"
            answer = json.loads(self._receive_line(deadline))
            phase = "deadline"
            self._apply_deadline(deadline)
        except TimeoutError as cause:
            self.close()
            raise TimeoutError(f"{method} {phase} timeout: {cause}") from cause
        except BaseException:
            self.close()
            raise
        if "error" in answer:
            raise RuntimeError(f"{method}: {answer['error']}")
        return answer["result"]

    def _send_all(self, payload: bytes, deadline: float | None) -> None:
        view, sent = memoryview(payload), 0
        while sent < len(view):
            self._apply_deadline(deadline)
            assert self.sock is not None
            count = self.sock.send(view[sent:])
            if count == 0:
                raise ConnectionError("automation connection closed during send")
            sent += count

    def _receive_line(self, deadline: float | None) -> bytes:
        while True:
            nl = self.recv_buffer.find(b"\n")
            if nl >= 0:
                line = bytes(self.recv_buffer[:nl])
                del self.recv_buffer[: nl + 1]
                return line
            self._apply_deadline(deadline)
            assert self.sock is not None
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("automation connection closed before a complete response")
            self.recv_buffer.extend(chunk)

    def _apply_deadline(self, deadline: float | None) -> None:
        if self.sock is None:
            raise OSError("automation connection is closed")
        if deadline is None:
            self.sock.settimeout(15.0)
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("automation deadline exceeded")
        self.sock.settimeout(remaining)

    def eval(self, script: str, deadline: float | None = None) -> Any:
        return self.call("eval", {"window": self.window, "script": script}, deadline=deadline)["value"]

    def menu(self, *path: str, deadline: float | None = None) -> Any:
        return self.call("menu", {"window": self.window, "path": list(path)}, deadline=deadline)

    def close(self) -> None:
        self.recv_buffer.clear()
        sock, self.sock = self.sock, None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def capture_window(automation: Automation, path: Path, *, window: int | None = None) -> Path:
    capture = automation.call("capture", {"window": automation.window if window is None else window})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(base64.b64decode(capture["png"]))
    if capture["width"] <= 0 or capture["height"] <= 0:
        raise AssertionError("window capture has no pixels")
    return path


def capture_scene(
    automation: Automation, name: str, *, window: int | None = None, artifacts_dir: Path | None = None
) -> Path | None:
    target = artifacts_dir or (Path(d) if (d := os.environ.get("KUROBAKO_SCENE_DIR")) else None)
    if target is None:
        return None
    path = capture_window(automation, target / name, window=window)
    print(f"scene: {path.resolve()}")
    return path


_SETPRIV = shutil.which("setpriv") if sys.platform.startswith("linux") else None


def with_pdeathsig(argv: list[str]) -> list[str]:
    # 通过 setpriv 在 exec 目标进程前绑定父死信号，避免在多线程测试进程中用 preexec_fn 死锁
    if _SETPRIV:
        return [_SETPRIV, "--pdeathsig", "TERM", "--", *argv]
    return argv


def set_parent_death_signal(parent_pid: int, sig: int = signal.SIGTERM) -> None:
    # PR_SET_PDEATHSIG=1 后复检 PPID，消除父进程在调用前已退出引起的竞态窗口
    if not sys.platform.startswith("linux"):
        return
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    if libc.prctl(1, int(sig), 0, 0, 0) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))
    if os.getppid() != parent_pid:
        os.kill(os.getpid(), sig)


def _prepare_isolated_runtime(temp_path: Path, env: dict[str, str], *, strip_session_bus: bool) -> Path:
    runtime_dir = temp_path / "runtime"
    runtime_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(runtime_dir, 0o700)
    # 只覆写传给子进程的环境字典，保留宿主 os.environ["XDG_RUNTIME_DIR"] 供宿主总线防误连校验使用
    env["XDG_RUNTIME_DIR"] = str(runtime_dir)
    env.pop("DISPLAY", None)
    env.pop("WAYLAND_DISPLAY", None)
    env.pop("WAYLAND_SOCKET", None)
    if strip_session_bus:
        for key in (
            "DBUS_SESSION_BUS_ADDRESS",
            "DBUS_STARTER_ADDRESS",
            "DBUS_STARTER_BUS_TYPE",
            "PIPEWIRE_RUNTIME_DIR",
            "PIPEWIRE_REMOTE",
            "PULSE_SERVER",
            "PULSE_COOKIE",
            "PULSE_RUNTIME_PATH",
        ):
            env.pop(key, None)
    return runtime_dir


def _popen_session(argv: list[str], **kwargs: Any) -> subprocess.Popen[Any]:
    if os.name == "nt":
        flags = int(kwargs.pop("creationflags", 0)) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        return subprocess.Popen(argv, creationflags=flags, **kwargs)
    process = subprocess.Popen(with_pdeathsig(argv), start_new_session=True, **kwargs)
    setattr(process, "_kurobako_own_pgid", True)
    return process


popen_session = _popen_session


def is_pid_alive(pid: int) -> bool:
    if os.name == "nt":
        kernel32 = getattr(ctypes, "windll", None)
        if kernel32 is None:
            return False
        handle = kernel32.kernel32.OpenProcess(0x1000, False, int(pid))
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel32.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == 259
        finally:
            kernel32.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def kill_process_hard(process: subprocess.Popen[Any], timeout: float = 5.0) -> None:
    """跨平台模拟进程硬崩溃（POSIX SIGKILL 整组 / Windows taskkill /F /T）"""
    if process.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(process.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
                check=False,
            )
        except OSError:
            try:
                process.kill()
            except OSError:
                pass
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            try:
                process.kill()
            except OSError:
                pass
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        pass


def _pgid_alive(pgid: int) -> bool:
    if os.name == "nt":
        return False
    try:
        os.killpg(pgid, 0)
        return True
    except (ProcessLookupError, PermissionError):
        return False


def stop_process(process: subprocess.Popen[Any], timeout: float = 3.0) -> None:
    """优先按进程组/进程树优雅终止，超时后强杀回收全部后代进程"""
    if os.name == "nt":
        if process.poll() is not None:
            return
        try:
            process.terminate()
            process.wait(timeout=timeout)
            return
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(process.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
        except OSError:
            try:
                process.kill()
            except OSError:
                pass
        try:
            process.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            pass
        return

    leader_exited = process.poll() is not None
    pgid: int | None = None
    if not leader_exited:
        try:
            pgid = process.pid if os.getpgid(process.pid) == process.pid else None
        except OSError:
            pgid = None
    elif getattr(process, "_kurobako_own_pgid", False) and process.pid != os.getpgrp() and _pgid_alive(process.pid):
        pgid = process.pid
    else:
        return

    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pgid, sig) if pgid is not None else process.send_signal(sig)
        except OSError:
            pass
        deadline = time.monotonic() + timeout
        if process.poll() is None:
            try:
                process.wait(timeout=max(0.0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                continue
        if pgid is None:
            return
        while _pgid_alive(pgid) and time.monotonic() < deadline:
            time.sleep(0.05)
        if not _pgid_alive(pgid):
            return


def wait_for_exit(process: subprocess.Popen[Any], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    if process.poll() is None:
        raise AssertionError("application did not exit after the quit action")
    if process.returncode != 0:
        raise AssertionError(f"application exited with status {process.returncode}")


def wait_until(
    predicate: Callable[[], Any], label: str, *, timeout: float = 10.0, deadline: float | None = None, interval: float = 0.1
) -> Any:
    end = deadline if deadline is not None else time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < end:
        try:
            value = predicate()
            if value:
                return value
        except Exception as cause:
            last_error = cause
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(interval, remaining))
    raise AssertionError(f"timed out waiting for {label}{f': {last_error}' if last_error else ''}")


def wait_for(
    automation: Automation, script: str, label: str, *, condition: Callable[[], Any] | None = None,
    timeout: float = 10.0, deadline: float | None = None, interval: float = 0.1,
) -> Any:
    end = deadline if deadline is not None else time.monotonic() + timeout
    return wait_until(condition or (lambda: automation.eval(script, deadline=end)), label, deadline=end, interval=interval)


def wait_for_socket(socket_path: str | Path, process: subprocess.Popen[Any], timeout: float = 15.0) -> None:
    target, deadline = str(socket_path), time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise AssertionError(f"application exited before opening automation socket (status {process.returncode})")
        # Windows 上 AF_UNIX 套接字是重解析点，os.path.exists 可能返回 False，用 lexists 判断存在性
        if os.path.lexists(target):
            with open_unix_socket() as probe:
                try:
                    probe.settimeout(1.0)
                    probe.connect(target)
                    return
                except OSError:
                    pass
        time.sleep(0.05)
    raise AssertionError(f"automation socket did not appear: {target}")


def first_window_id(socket_path: str | Path, timeout: float = 10.0) -> int:
    deadline, last_error = time.monotonic() + timeout, None
    while time.monotonic() < deadline:
        try:
            with Automation(socket_path, window=0, deadline=deadline) as client:
                windows = client.call("windows", deadline=deadline)["windows"]
                if windows:
                    return int(windows[0]["id"])
        except Exception as cause:
            last_error = cause
        time.sleep(0.1)
    raise AssertionError(f"application did not expose a window: {last_error}")


def window_visible(automation: Automation, deadline: float | None = None) -> bool | None:
    return next((bool(w["visible"]) for w in automation.call("windows", deadline=deadline)["windows"] if w["id"] == automation.window), None)


def make_app_env(
    base_env: dict[str, str], config_home: Path, data_home: Path, socket_path: str | Path, *, extra: dict[str, str] | None = None
) -> dict[str, str]:
    require_short_unix_socket(socket_path)
    config_home.mkdir(parents=True, exist_ok=True)
    data_home.mkdir(parents=True, exist_ok=True)
    user_data_dir = config_home / "Kurobako"
    user_data_dir.mkdir(parents=True, exist_ok=True)
    env = {
        **base_env,
        "XDG_CONFIG_HOME": str(config_home),
        "XDG_DATA_HOME": str(data_home),
        "KUROBAKO_DATA_DIR": str(user_data_dir),
        "MYGO_AUTOMATION": str(socket_path),
        "KUROBAKO_LOOPBACK_ONLY": "1",
        "MYGO_LOCALE": "zh-Hans",
        **(extra or {}),
    }
    env.pop("MYGO_NATIVE_SQLITECORE", None)
    return env


def make_scenario_env(
    desktop_env: dict[str, str],
    scenario_dir: Path,
    socket_path: str | Path,
    *,
    content_size: str = "1280x860",
    extra: dict[str, str] | None = None,
) -> dict[str, str]:
    """基于已启动的 isolated_desktop 环境派生隔离场景 env，分配独立 config/data 目录与窗口尺寸"""
    return make_app_env(
        desktop_env,
        scenario_dir / "config",
        scenario_dir / "data",
        socket_path,
        extra={"KUROBAKO_E2E_CONTENT_SIZE": content_size, **(extra or {})},
    )


def remove_document_mount_dir(directory: Path) -> None:
    # 会话总线退出后 document portal 可能仍在收尾卸载
    deadline = time.monotonic() + 3.0
    while True:
        try:
            directory.rmdir()
            return
        except FileNotFoundError:
            return
        except OSError as cause:
            if cause.errno not in (errno.EBUSY, errno.ENOTCONN) or time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


@contextmanager
def isolated_session_bus(temp_path: Path, env: dict[str, str]):
    daemon = shutil.which("dbus-daemon")
    if not daemon:
        raise RuntimeError("desktop E2E requires dbus-daemon")
    bus_path = require_short_unix_socket(temp_path / "bus")
    runtime_dir = _prepare_isolated_runtime(temp_path, env, strip_session_bus=True)
    log = (temp_path / "dbus.log").open("w")
    process = _popen_session(
        [daemon, "--session", "--nofork", "--print-address=1", f"--address=unix:path={bus_path}"],
        env=env,
        stdout=subprocess.PIPE, stderr=log, text=True,
    )
    previous = os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    try:
        assert process.stdout is not None
        address = process.stdout.readline().strip()
        if not address:
            log.flush()
            raise RuntimeError(f"isolated D-Bus session did not start:\n{(temp_path / 'dbus.log').read_text(errors='replace')}")
        env["DBUS_SESSION_BUS_ADDRESS"] = os.environ["DBUS_SESSION_BUS_ADDRESS"] = address
        yield address
    finally:
        if previous is None:
            os.environ.pop("DBUS_SESSION_BUS_ADDRESS", None)
        else:
            os.environ["DBUS_SESSION_BUS_ADDRESS"] = previous
        stop_process(process)
        if process.stdout is not None:
            process.stdout.close()
        log.close()
        remove_document_mount_dir(runtime_dir / "doc")


def serve_status_notifier_watcher() -> None:
    import dbus
    import dbus.mainloop.glib
    import dbus.service
    from gi.repository import GLib

    iface = "org.kde.StatusNotifierWatcher"
    props_iface = "org.freedesktop.DBus.Properties"
    ctl_iface = "org.kurobako.E2E.StatusNotifierWatcher"

    class Watcher(dbus.service.Object):
        def __init__(self, bus):
            super().__init__(bus, "/StatusNotifierWatcher")
            self.items: list[str] = []
            self._item_owners: dict[str, str] = {}
            self._reacquiring = False

        @dbus.service.method(iface, in_signature="s", out_signature="", sender_keyword="sender")
        def RegisterStatusNotifierItem(self, service, sender=None):
            if sender:
                self._item_owners[str(service)] = str(sender)
            if service not in self.items:
                self.items.append(service)
                self.StatusNotifierItemRegistered(service)
                self.PropertiesChanged(iface, {"RegisteredStatusNotifierItems": dbus.Array(self.items, signature="s")}, [])

        @dbus.service.method(ctl_iface, in_signature="", out_signature="")
        def ReacquireBusName(self):
            # 上游 libayatana-appindicator3-0.6.0 竞态：g_bus_watch_name 先于 g_bus_get 回调时
            # name_appeared_handler 向 g_dbus_proxy_new 传入 NULL connection，watcher_proxy 永久为空且不重试；
            # 短暂释放并重占 BusName 可再次触发 g_bus_watch_name，让已就绪的连接完成托盘注册。
            # 退出条件：升级至包含对应修复的 libayatana-appindicator3 或 mygo 版本后移除
            if self._reacquiring:
                return
            self._reacquiring = True
            bus.release_name(iface)

            def reacquire():
                try:
                    bus.request_name(iface, dbus.bus.NAME_FLAG_DO_NOT_QUEUE)
                    self.StatusNotifierHostRegistered()
                finally:
                    self._reacquiring = False
                return False

            GLib.timeout_add(50, reacquire)

        def on_name_owner_changed(self, name, _old_owner, new_owner):
            if new_owner:
                return
            # 仅按失去所有权的 name 本身匹配，避免存活进程释放 well-known 名称时凭 old_owner 误删其托盘项
            lost = str(name)
            removed = [s for s in self.items if self._item_owners.get(s) == lost or str(s) == lost]
            if not removed:
                return
            for service in removed:
                self.items.remove(service)
                self._item_owners.pop(service, None)
                self.StatusNotifierItemUnregistered(service)
            self.PropertiesChanged(iface, {"RegisteredStatusNotifierItems": dbus.Array(self.items, signature="s")}, [])

        @dbus.service.method(iface, in_signature="s", out_signature="")
        def RegisterStatusNotifierHost(self, _service):
            return

        @dbus.service.method(props_iface, in_signature="ss", out_signature="v")
        def Get(self, _iface, prop):
            props = self.properties_map()
            if prop in props:
                return props[prop]
            raise dbus.exceptions.DBusException("Unknown property", name="org.freedesktop.DBus.Error.UnknownProperty")

        @dbus.service.method(props_iface, in_signature="s", out_signature="a{sv}")
        def GetAll(self, _iface):
            return self.properties_map()

        def properties_map(self):
            return {
                "RegisteredStatusNotifierItems": dbus.Array(self.items, signature="s"),
                "IsStatusNotifierHostRegistered": dbus.Boolean(True),
                "ProtocolVersion": dbus.Int32(0),
            }

        @dbus.service.method(props_iface, in_signature="ssv", out_signature="")
        def Set(self, _iface, _prop, _value):
            raise dbus.exceptions.DBusException("Read-only property", name="org.freedesktop.DBus.Error.PropertyReadOnly")

        @dbus.service.signal(iface, signature="s")
        def StatusNotifierItemRegistered(self, service): ...

        @dbus.service.signal(iface, signature="s")
        def StatusNotifierItemUnregistered(self, service): ...

        @dbus.service.signal(iface, signature="")
        def StatusNotifierHostRegistered(self): ...

        @dbus.service.signal(iface, signature="")
        def StatusNotifierHostUnregistered(self): ...

        @dbus.service.signal(props_iface, signature="sa{sv}as")
        def PropertiesChanged(self, interface_name, changed, invalidated): ...

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    # 先导出对象并订阅 NameOwnerChanged，再申请 BusName，避免抢占名号后短暂未导出对象
    watcher = Watcher(bus)
    # 清理已退出进程的残留条目，避免多次冷启后 _open_tray_menu 反复撞上已失效对象
    bus.add_signal_receiver(
        watcher.on_name_owner_changed,
        signal_name="NameOwnerChanged",
        dbus_interface="org.freedesktop.DBus",
        bus_name="org.freedesktop.DBus",
        path="/org/freedesktop/DBus",
    )
    # BusName 必须维持强引用，防止进入主循环前被垃圾回收；ReacquireBusName 经 bus.release_name/request_name 重占名号
    _owned = dbus.service.BusName(iface, bus=bus, do_not_queue=True)
    watcher.StatusNotifierHostRegistered()
    GLib.MainLoop().run()


@contextmanager
def status_notifier_watcher(temp_path: Path, env: dict[str, str]):
    import dbus

    log_path = temp_path / "status-notifier-watcher.log"
    with log_path.open("w") as log:
        process = _popen_session(
            [sys.executable, str(Path(__file__).resolve())],
            env={**env, "KUROBAKO_E2E_SNI_WATCHER": "1"},
            stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            address, deadline = env["DBUS_SESSION_BUS_ADDRESS"], time.monotonic() + 10.0
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    log.flush()
                    raise RuntimeError(f"SNI watcher exited early:\n{log_path.read_text(errors='replace')}")
                bus = None
                try:
                    bus = dbus.bus.BusConnection(address)
                    if bus.name_has_owner("org.kde.StatusNotifierWatcher"):
                        watcher = bus.get_object(
                            "org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher", introspect=False
                        )
                        dbus.Interface(watcher, "org.freedesktop.DBus.Properties").GetAll(
                            "org.kde.StatusNotifierWatcher", timeout=1
                        )
                        break
                except dbus.DBusException:
                    pass
                finally:
                    if bus is not None:
                        bus.close()
                time.sleep(0.05)
            else:
                raise RuntimeError("status notifier watcher did not acquire its bus name")
            yield
        finally:
            stop_process(process)


def find_menu_item(node: Any, label: str) -> Any:
    item_id, props, children = node
    if str(props.get("label", "")) == label:
        return item_id
    for child in children:
        if (found := find_menu_item(child, label)) is not None:
            return found
    return None


def _open_tray_menu(pid: int, address: str | None) -> tuple[Any, Any, Any]:
    import dbus

    bus = dbus.bus.BusConnection(address) if address else dbus.SessionBus()
    try:
        dbus_obj = bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus")
        services: list[str] = []
        for name in (str(n) for n in bus.list_names() if str(n).startswith(":")):
            try:
                if dbus_obj.GetConnectionUnixProcessID(name, dbus_interface="org.freedesktop.DBus") == pid:
                    services.append(name)
            except dbus.DBusException:
                continue
        if not services:
            raise AssertionError("application has no session bus connection")
        # 同进程可能存在多个 D-Bus 连接（如 GTK/AppIndicator 主循环连接与辅助只发连接），按序号逐一探测并跳过耗时 Introspect
        services.sort(key=lambda n: tuple(int(p) for p in n.lstrip(":").split(".") if p.isdigit()))

        watcher = bus.get_object("org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher")
        registered = [
            str(x) for x in dbus.Interface(watcher, "org.freedesktop.DBus.Properties").Get(
                "org.kde.StatusNotifierWatcher", "RegisteredStatusNotifierItems"
            )
        ]
        item = None
        matched_service = None
        all_paths = [v for v in registered if v.startswith("/")]
        preferred_paths = [v for v in all_paths if f"mygo_{pid}_" in v]
        fallback_paths = [v for v in all_paths if v not in preferred_paths]
        probe_errors: list[str] = []
        # 优先探测属于目标 pid 的路径，且单次 GetAll 超时收敛为 0.5s，避免次级只发连接阻塞整个轮询预算
        for path_group in (preferred_paths, fallback_paths):
            if not path_group:
                continue
            for service in services:
                for path in path_group:
                    try:
                        props = dbus.Interface(
                            bus.get_object(service, path, introspect=False), "org.freedesktop.DBus.Properties"
                        ).GetAll("org.kde.StatusNotifierItem", timeout=0.5)
                    except dbus.DBusException as exc:
                        probe_errors.append(f"{service}{path}: {exc.get_dbus_name() or exc}")
                        continue
                    if str(props.get("Id", "")).startswith(f"mygo-{pid}-"):
                        item = props
                        matched_service = service
                        break
                if item is not None:
                    break
            if item is not None:
                break
        if item is None or matched_service is None:
            raise AssertionError(
                f"application tray item is not registered "
                f"(pid={pid}, services={services}, registered={registered}, errors={probe_errors})"
            )

        menu_iface = dbus.Interface(bus.get_object(matched_service, str(item["Menu"])), "com.canonical.dbusmenu")
        return bus, menu_iface, dbus
    except BaseException:
        if address:
            bus.close()
        raise


def _collect_menu_labels(node: Any, labels: list[str]) -> None:
    _, props, children = node
    label = str(props.get("label", ""))
    if label:
        labels.append(label)
    for child in children:
        _collect_menu_labels(child, labels)


def tray_menu_labels(pid: int, bus_address: str | None = None) -> list[str]:
    """读取应用托盘菜单标签，用于验证语言热重建而不触发菜单动作"""
    address = bus_address or os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    bus, menu_iface, dbus = _open_tray_menu(pid, address)
    try:
        _, layout = menu_iface.GetLayout(0, -1, dbus.Array([], signature="s"))
        labels: list[str] = []
        _collect_menu_labels(layout, labels)
        return labels
    finally:
        if address:
            bus.close()


def _reacquire_sni_watcher(address: str | None) -> None:
    import dbus

    bus = dbus.bus.BusConnection(address) if address else dbus.SessionBus()
    try:
        watcher = bus.get_object("org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher", introspect=False)
        dbus.Interface(watcher, "org.kurobako.E2E.StatusNotifierWatcher").ReacquireBusName(timeout=1)
    except dbus.DBusException:
        pass
    finally:
        if address:
            bus.close()


def _poll_tray(
    action: Callable[[], Any],
    label: str,
    *,
    bus_address: str | None,
    timeout: float,
) -> Any:
    address = bus_address or os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    started = time.monotonic()
    reacquired = False

    def step() -> Any:
        nonlocal reacquired
        try:
            return action()
        except AssertionError as cause:
            # 超过 2s 仍未注册时仅触发 1 次 Watcher 名号重占，恢复 libayatana-appindicator3 上游竞态；
            # 若应用确未创建托盘，后续仍持续轮询直至 timeout 并稳定失败
            if (
                not reacquired
                and time.monotonic() - started >= 2.0
                and "application tray item is not registered" in str(cause)
            ):
                reacquired = True
                _reacquire_sni_watcher(address)
            raise

    return wait_until(step, label, timeout=timeout, interval=0.1)


def wait_tray_menu_labels(
    pid: int,
    expected: list[str],
    label: str = "tray menu labels",
    *,
    bus_address: str | None = None,
    timeout: float = 10.0,
) -> list[str]:
    """轮询等待应用托盘菜单标签与预期一致，超时时附带最后读取的标签与错误"""
    last_labels: list[str] | None = None

    def matched() -> list[str] | None:
        nonlocal last_labels
        labels = tray_menu_labels(pid, bus_address=bus_address)
        last_labels = labels
        return labels if labels == expected else None

    try:
        return _poll_tray(matched, label, bus_address=bus_address, timeout=timeout)
    except AssertionError as cause:
        raise AssertionError(f"{cause} (expected={expected!r}, last_labels={last_labels!r})") from cause


def restore_from_tray(
    pid: int, *, label: str = "显示 Kurobako", bus_address: str | None = None, timeout: float = 10.0
) -> None:
    address = bus_address or os.environ.get("DBUS_SESSION_BUS_ADDRESS")

    def click_target() -> bool:
        bus, menu_iface, dbus = _open_tray_menu(pid, address)
        try:
            _, layout = menu_iface.GetLayout(0, -1, dbus.Array([], signature="s"))
            target = find_menu_item(layout, label)
            if target is None:
                labels: list[str] = []
                _collect_menu_labels(layout, labels)
                raise AssertionError(f"tray menu has no item labeled {label!r} (got {labels!r})")
            menu_iface.Event(target, "clicked", dbus.UInt32(0, variant_level=1), 0)
            return True
        finally:
            if address:
                bus.close()

    _poll_tray(click_target, f"restore from tray ({label!r})", bus_address=address, timeout=timeout)


def has_null_sink(objects: list[dict[str, Any]]) -> bool:
    return any(
        obj.get("type") == "PipeWire:Interface:Node"
        and obj.get("info", {}).get("props", {}).get("node.name") == NULL_SINK_NAME
        and obj.get("info", {}).get("props", {}).get("media.class") == "Audio/Sink"
        for obj in objects
    )


def has_default_sink(objects: list[dict[str, Any]]) -> bool:
    for obj in objects:
        if obj.get("type") != "PipeWire:Interface:Metadata":
            continue
        for item in obj.get("metadata") or obj.get("info", {}).get("metadata") or []:
            if item.get("key") != "default.audio.sink":
                continue
            val = item.get("value")
            if isinstance(val, str):
                try:
                    val = json.loads(val)
                except json.JSONDecodeError:
                    continue
            if isinstance(val, dict) and val.get("name") == NULL_SINK_NAME:
                return True
    return False


def _wait_pw_ready(
    env: dict[str, str], pw_dump: str, proc: subprocess.Popen[Any], log_path: Path, predicate: Callable[[list[dict[str, Any]]], bool], label: str
) -> None:
    deadline, last_error = time.monotonic() + 10.0, None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"{label} exited early:\n{log_path.read_text(errors='replace')}")
        try:
            res = subprocess.run([pw_dump], env=env, capture_output=True, text=True, timeout=2)
            if res.returncode == 0 and predicate(json.loads(res.stdout)):
                return
            if res.returncode != 0:
                last_error = res.stderr.strip()
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as cause:
            last_error = str(cause)
        time.sleep(0.05)
    raise RuntimeError(f"{label} did not become ready{f': {last_error}' if last_error else ''}")


@contextmanager
def isolated_audio(temp_path: Path, env: dict[str, str], runtime_dir: Path):
    cmds = {name: shutil.which(name) for name in ("pipewire", "pipewire-pulse", "wireplumber", "pw-dump")}
    if missing := [n for n, p in cmds.items() if p is None]:
        raise RuntimeError(f"headless E2E requires {', '.join(missing)}")

    pulse_dir = runtime_dir / "pulse"
    require_short_unix_socket(runtime_dir / "pipewire-0")
    require_short_unix_socket(pulse_dir / "native")
    pulse_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(pulse_dir, 0o700)
    cookie = pulse_dir / "cookie"
    cookie.touch(mode=0o600)
    os.chmod(cookie, 0o600)

    env.update(
        {
            "PIPEWIRE_RUNTIME_DIR": str(runtime_dir),
            "PIPEWIRE_REMOTE": "pipewire-0",
            "PULSE_SERVER": f"unix:{pulse_dir / 'native'}",
            "PULSE_COOKIE": str(cookie),
            "PULSE_RUNTIME_PATH": str(pulse_dir),
        }
    )
    state_home, cache_home = temp_path / "state", temp_path / "cache"
    state_home.mkdir(mode=0o700, exist_ok=True)
    cache_home.mkdir(mode=0o700, exist_ok=True)
    audio_env = {**env, "XDG_STATE_HOME": str(state_home), "XDG_CACHE_HOME": str(cache_home)}
    (pw_conf := temp_path / "pipewire.conf").write_text(PIPEWIRE_CONFIG)
    (pulse_conf := temp_path / "pipewire-pulse.conf").write_text(PIPEWIRE_PULSE_CONFIG)

    procs: list[subprocess.Popen[Any]] = []
    logs = []

    def spawn(argv: list[str], log_name: str) -> tuple[subprocess.Popen[Any], Path]:
        log_path = temp_path / log_name
        handle = log_path.open("w")
        logs.append(handle)
        proc = _popen_session(argv, env=audio_env, stdout=handle, stderr=subprocess.STDOUT)
        procs.append(proc)
        return proc, log_path

    try:
        pw, pw_log = spawn([str(cmds["pipewire"]), "-c", str(pw_conf)], "pipewire.log")
        _wait_pw_ready(audio_env, str(cmds["pw-dump"]), pw, pw_log, has_null_sink, "isolated PipeWire null sink")
        wp, wp_log = spawn([str(cmds["wireplumber"]), "-p", "policy"], "wireplumber.log")
        _wait_pw_ready(audio_env, str(cmds["pw-dump"]), wp, wp_log, has_default_sink, "isolated WirePlumber default sink")
        pulse, pulse_log = spawn([str(cmds["pipewire-pulse"]), "-c", str(pulse_conf)], "pipewire-pulse.log")
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline and not (pulse_dir / "native").exists():
            if pulse.poll() is not None:
                raise RuntimeError(f"pipewire-pulse exited early:\n{pulse_log.read_text(errors='replace')}")
            time.sleep(0.05)
        if not (pulse_dir / "native").exists():
            raise RuntimeError(f"pipewire-pulse socket did not appear: {pulse_dir / 'native'}")
        yield
    finally:
        for proc in reversed(procs):
            stop_process(proc)
        for handle in logs:
            handle.close()


@contextmanager
def isolated_display(
    temp_path: Path, env: dict[str, str], *, content_size: str = "1280x860", monitor_size: str = "1440x1000"
):
    """启动完全隔离的无头 mutter 合成器与虚拟音频栈（严禁连接宿主桌面）"""
    mutter = shutil.which("mutter")
    if not mutter:
        raise RuntimeError("headless E2E requires mutter")
    runtime_dir = _prepare_isolated_runtime(temp_path, env, strip_session_bus=False)
    env.setdefault("KUROBAKO_E2E_CONTENT_SIZE", content_size)
    env["WEBKIT_DISABLE_DMABUF_RENDERER"] = "1"
    # 限制 Mesa llvmpipe 软件光栅化线程数，避免无头 mutter 与 WebKitWebProcess 默认拉起满核线程争抢 CPU
    env.setdefault("LP_NUM_THREADS", "2")
    display_name = f"kurobako-e2e-{os.getpid()}"
    wayland_sock = require_short_unix_socket(runtime_dir / display_name)
    with isolated_audio(temp_path, env, runtime_dir):
        log_path = temp_path / "mutter.log"
        with log_path.open("w") as mutter_log:
            compositor = _popen_session(
                [mutter, "--wayland", "--headless", "--no-x11", "--virtual-monitor", monitor_size, "--wayland-display", display_name],
                env=env, stdout=mutter_log, stderr=subprocess.STDOUT,
            )
            try:
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline and not wayland_sock.exists():
                    if compositor.poll() is not None:
                        mutter_log.flush()
                        raise RuntimeError(f"headless mutter exited early:\n{log_path.read_text(errors='replace')}")
                    time.sleep(0.05)
                if not wayland_sock.exists():
                    raise RuntimeError(f"headless Wayland socket did not appear: {wayland_sock}")
                env.update({"WAYLAND_DISPLAY": display_name, "GDK_BACKEND": "wayland"})
                yield
            finally:
                stop_process(compositor)


def _ensure_isolated_xdg_dir(env: dict[str, str], key: str, temp_path: Path, default_name: str) -> Path:
    resolved_temp = temp_path.resolve()
    target = resolved_temp / default_name
    raw = env.get(key)
    if raw:
        candidate = Path(raw)
        if candidate.is_absolute():
            resolved = candidate.resolve()
            if resolved != resolved_temp and resolved.is_relative_to(resolved_temp):
                target = resolved
    target.mkdir(parents=True, exist_ok=True)
    env[key] = str(target)
    return target


@contextmanager
def isolated_desktop(
    temp_path: Path, env: dict[str, str], *, prepare_environment: Callable[[Path, dict[str, str]], None] | None = None,
    content_size: str = "1280x860", monitor_size: str = "1440x1000",
):
    """组合初始化隔离配置目录与桌面会话（Linux 走无头 mutter/D-Bus/PipeWire；macOS/Windows 直启隔离数据目录）"""
    # 共享桌面可能直接传入 os.environ.copy()，强制收口到 temp_path 内避免桌面服务继承宿主 XDG 目录
    config_home = _ensure_isolated_xdg_dir(env, "XDG_CONFIG_HOME", temp_path, "config")
    _ensure_isolated_xdg_dir(env, "XDG_DATA_HOME", temp_path, "data")
    user_data_dir = config_home / "Kurobako"
    user_data_dir.mkdir(parents=True, exist_ok=True)
    env["KUROBAKO_DATA_DIR"] = str(user_data_dir)
    env.setdefault("KUROBAKO_LOOPBACK_ONLY", "1")
    env.setdefault("KUROBAKO_E2E_CONTENT_SIZE", content_size)
    if not sys.platform.startswith("linux"):
        if prepare_environment is not None:
            prepare_environment(temp_path, env)
        yield env
        return
    _prepare_isolated_runtime(temp_path, env, strip_session_bus=True)
    # 在隔离总线和合成器启动前执行钩子，使总线激活服务与 mutter 继承预设环境
    if prepare_environment is not None:
        prepare_environment(temp_path, env)
    with isolated_session_bus(temp_path, env), status_notifier_watcher(temp_path, env), isolated_display(
        temp_path, env, content_size=content_size, monitor_size=monitor_size
    ):
        yield env


@dataclass
class AppSession:
    """运行中的应用实例会话，支持单/双进程并发编排与进程组清理"""

    process: subprocess.Popen[Any]
    automation: Automation
    window: int
    pid: int
    socket_path: Path
    log_path: Path
    log_file: Any
    env: dict[str, str]

    def close(self, *, graceful: bool = True, timeout: float = 5.0) -> None:
        try:
            if graceful and self.process.poll() is None:
                try:
                    self.automation.menu("文件", "退出 Kurobako")
                    wait_for_exit(self.process, timeout=timeout)
                except Exception:
                    pass
        finally:
            from . import db

            self.automation.close()
            stop_process(self.process)
            db.unregister_pid_data_dir(self.pid)
            try:
                self.log_file.close()
            except OSError:
                pass


def start_app(
    app: Path, env: dict[str, str], socket_path: str | Path, log_path: Path, *, socket_timeout: float = 20.0, wait_selector: str | None = None
) -> AppSession:
    from . import db

    sock = Path(require_short_unix_socket(socket_path))
    if os.path.lexists(sock):
        sock.unlink()
    child_env = {**env, "MYGO_AUTOMATION": str(sock)}
    log_file = log_path.open("w")
    process = _popen_session([str(app)], cwd=app.parent, env=child_env, stdout=log_file, stderr=subprocess.STDOUT)
    if data_dir := child_env.get("KUROBAKO_DATA_DIR"):
        db.register_pid_data_dir(process.pid, Path(data_dir))
    elif config_home := child_env.get("XDG_CONFIG_HOME"):
        db.register_pid_data_dir(process.pid, Path(config_home) / "Kurobako")
    automation: Automation | None = None
    try:
        wait_for_socket(sock, process, timeout=socket_timeout)
        window = first_window_id(sock)
        automation = Automation(sock, window)
        if wait_selector:
            wait_for(automation, f"return !!document.querySelector({json.dumps(wait_selector)})", wait_selector)
        return AppSession(process, automation, window, process.pid, sock, log_path, log_file, child_env)
    except BaseException as cause:
        if automation is not None:
            automation.close()
        stop_process(process)
        db.unregister_pid_data_dir(process.pid)
        log_file.flush()
        log_file.close()
        if isinstance(cause, Exception):
            print(log_path.read_text(errors="replace"), file=sys.stderr)
        raise


@contextmanager
def app_session(
    app: Path, env: dict[str, str], socket_path: str | Path, log_path: Path,
    *, socket_timeout: float = 20.0, wait_selector: str | None = None, graceful_close: bool = True,
):
    session = start_app(app, env, socket_path, log_path, socket_timeout=socket_timeout, wait_selector=wait_selector)
    failed = False
    try:
        yield session
    except BaseException as cause:
        failed = True
        session.log_file.flush()
        if isinstance(cause, Exception):
            print(session.log_path.read_text(errors="replace"), file=sys.stderr)
        raise
    finally:
        session.close(graceful=graceful_close and not failed)


def launch_and_run(
    app: Path, env: dict[str, str], socket_path: str | Path, log_path: Path, run: Callable[[Automation, int, int], Any],
    *, expect_exit: bool = True, socket_timeout: float = 15.0, exit_timeout: float = 10.0,
) -> Any:
    with app_session(app, env, socket_path, log_path, socket_timeout=socket_timeout, graceful_close=False) as session:
        result = run(session.automation, session.window, session.pid)
        if expect_exit:
            wait_for_exit(session.process, timeout=exit_timeout)
        return result


def run_in_desktop(
    ctx: SuiteContext,
    prefix: str,
    log_name: str,
    flow: Callable[[Automation, Path, dict[str, str], int], Any],
    *,
    content_size: str = "1280x860",
    desktop: tuple[Path, dict[str, str]] | None = None,
    extra_env: dict[str, str] | None = None,
    prepare_environment: Callable[[Path, dict[str, str]], None] | None = None,
) -> Any:
    """在复用桌面或新启动的隔离桌面中分配独立 config/data 子目录与短 socket 并执行单个应用会话"""
    if desktop is not None:
        if prepare_environment is not None:
            raise ValueError("prepare_environment requires a fresh isolated desktop")
        desktop_temp, desktop_env = desktop
        scenario_name = Path(log_name).stem
        scenario_dir = desktop_temp / scenario_name
        socket_path = desktop_temp / f"{scenario_name}.sock"
        env = make_scenario_env(
            desktop_env,
            scenario_dir,
            socket_path,
            content_size=content_size,
            extra={**ctx.extra_env, **(extra_env or {})},
        )
        return launch_and_run(
            ctx.app,
            env,
            socket_path,
            scenario_dir / log_name,
            lambda automation, _w, pid: flow(automation, scenario_dir, env, pid),
        )
    with ctx.make_temp_dir(prefix=prefix) as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra={**ctx.extra_env, **(extra_env or {})},
        )
        with isolated_desktop(
            temp_path, env, prepare_environment=prepare_environment, content_size=content_size
        ):
            return launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / log_name,
                lambda automation, _w, pid: flow(automation, temp_path, env, pid),
            )


def run_two_phase_suite(
    ctx: SuiteContext,
    run_first: Callable[[Automation, int, int, Path, dict[str, str]], Any],
    run_restart: Callable[[Automation, int, int, Any, Path, dict[str, str]], Any] | None = None,
    *, prepare_environment: Callable[[Path, dict[str, str]], None] | None = None,
    env_overrides: dict[str, str] | None = None, content_size: str = "1280x860",
) -> Any:
    """在单一隔离无头桌面会话中依次执行首轮运行与同数据目录重启校验"""
    with ctx.make_temp_dir() as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(), temp_path / "config", temp_path / "data", socket_path,
            extra={**ctx.extra_env, **(env_overrides or {})},
        )
        with isolated_desktop(temp_path, env, prepare_environment=prepare_environment, content_size=content_size):
            state = launch_and_run(
                ctx.app, env, socket_path, temp_path / "first.log", lambda a, w, p: run_first(a, w, p, temp_path, env)
            )
            if run_restart is None:
                return state
            return launch_and_run(
                ctx.app, env, socket_path, temp_path / "second.log", lambda a, w, p: run_restart(a, w, p, state, temp_path, env)
            )


if __name__ == "__main__":
    serve_status_notifier_watcher()
