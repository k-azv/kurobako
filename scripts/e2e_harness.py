#!/usr/bin/env python3
"""桌面 E2E 共用的隔离环境、automation 客户端与断言"""

import argparse
import base64
from contextlib import contextmanager
import errno
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path


class Automation:
    def __init__(self, socket_path: str, window: int, deadline=None):
        self.window = window
        self.next_id = 0
        self.recv_buffer = bytearray()
        self.sock = socket.socket(socket.AF_UNIX)
        try:
            self._apply_deadline(deadline)
            self.sock.connect(socket_path)
        except BaseException:
            self.close()
            raise

    def call(self, method: str, params=None, deadline=None):
        self.next_id += 1
        request = {"id": self.next_id, "method": method}
        if params is not None:
            request["params"] = params
        payload = (json.dumps(request) + "\n").encode()
        phase = "send"
        try:
            self._send_all(payload, deadline)
            phase = "receive"
            answer = json.loads(self._receive_line(deadline))
            phase = "deadline"
            self._apply_deadline(deadline)
        except TimeoutError as cause:
            self.close()
            raise TimeoutError(f"{method} {phase} timeout: {cause}") from cause
        except OSError:
            self.close()
            raise
        except BaseException:
            self.close()
            raise
        if "error" in answer:
            raise RuntimeError(f"{method}: {answer['error']}")
        return answer["result"]

    def _send_all(self, payload, deadline):
        view = memoryview(payload)
        sent = 0
        while sent < len(view):
            self._apply_deadline(deadline)
            count = self.sock.send(view[sent:])
            if count == 0:
                raise ConnectionError("automation connection closed during send")
            sent += count

    def _receive_line(self, deadline):
        while True:
            newline = self.recv_buffer.find(b"\n")
            if newline >= 0:
                line = bytes(self.recv_buffer[:newline])
                del self.recv_buffer[: newline + 1]
                return line
            self._apply_deadline(deadline)
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError(
                    "automation connection closed before a complete response"
                )
            self.recv_buffer.extend(chunk)

    def _apply_deadline(self, deadline):
        if self.sock is None:
            raise OSError("automation connection is closed")
        if deadline is None:
            self.sock.settimeout(15.0)
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("automation deadline exceeded")
        self.sock.settimeout(remaining)

    def eval(self, script: str, deadline=None):
        return self.call(
            "eval", {"window": self.window, "script": script}, deadline=deadline
        )["value"]

    def menu(self, *path: str, deadline=None):
        return self.call(
            "menu", {"window": self.window, "path": list(path)}, deadline=deadline
        )

    def close(self):
        self.recv_buffer.clear()
        sock = self.sock
        self.sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


UNIX_SOCKET_PATH_MAX = 108


def require_short_unix_socket(path):
    if len(os.fsencode(str(path))) + 1 > UNIX_SOCKET_PATH_MAX:
        raise RuntimeError(f"Unix socket path is too long: {path}")
    return path


def short_temp_dir(prefix: str = "kb-e2e-"):
    # Keep Unix domain socket paths under the 108-byte sockaddr_un budget even
    # when the caller inherits a long TMPDIR.
    base = "/tmp" if Path("/tmp").is_dir() else None
    return tempfile.TemporaryDirectory(dir=base, prefix=prefix)


def default_screenshot(script_name: str) -> Path:
    return Path(tempfile.gettempdir()) / f"kurobako-{script_name}-e2e-{os.getpid()}.png"


def open_create_project_dialog(automation: Automation):
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=new-project-button]')",
        "new project button",
    )
    automation.eval(
        "document.querySelector('[data-testid=new-project-button]').click();"
        "return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=create-project-dialog]') && "
        "!!document.querySelector('[data-testid=create-project-input]')",
        "create project dialog",
    )


def create_project(automation: Automation, name: str):
    open_create_project_dialog(automation)
    set_input(automation, "create-project-input", name)
    automation.eval(
        "document.querySelector('[data-testid=create-project-submit]').click();"
        "return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]')",
        "workspace",
    )
    return automation.eval(
        "return document.querySelector('[data-testid=workspace]').dataset.projectId;"
    )


def capture_window(automation: Automation, window: int, path: Path) -> Path:
    capture = automation.call("capture", {"window": window})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(base64.b64decode(capture["png"]))
    if capture["width"] <= 0 or capture["height"] <= 0:
        raise AssertionError("window capture has no pixels")
    return path


def capture_scene(automation: Automation, window: int, name: str):
    directory = os.environ.get("KUROBAKO_SCENE_DIR")
    if not directory:
        return None
    path = capture_window(automation, window, Path(directory) / name)
    print(f"scene: {path.resolve()}")
    return path


def serve_status_notifier_watcher():
    import dbus
    import dbus.mainloop.glib
    import dbus.service
    from gi.repository import GLib

    bus_name = "org.kde.StatusNotifierWatcher"
    object_path = "/StatusNotifierWatcher"
    interface = "org.kde.StatusNotifierWatcher"
    properties = "org.freedesktop.DBus.Properties"

    class Watcher(dbus.service.Object):
        def __init__(self, bus):
            super().__init__(bus, object_path)
            self.items = []

        @dbus.service.method(interface, in_signature="s", out_signature="")
        def RegisterStatusNotifierItem(self, service):
            if service not in self.items:
                self.items.append(service)
                self.StatusNotifierItemRegistered(service)
                self.PropertiesChanged(
                    interface,
                    {
                        "RegisteredStatusNotifierItems": dbus.Array(
                            self.items, signature="s"
                        )
                    },
                    [],
                )

        @dbus.service.method(interface, in_signature="s", out_signature="")
        def RegisterStatusNotifierHost(self, service):
            return

        @dbus.service.method(properties, in_signature="ss", out_signature="v")
        def Get(self, _interface, prop):
            return self.property_value(prop)

        @dbus.service.method(properties, in_signature="s", out_signature="a{sv}")
        def GetAll(self, _interface):
            return self.properties_map()

        def properties_map(self):
            return {
                "RegisteredStatusNotifierItems": dbus.Array(
                    self.items, signature="s"
                ),
                "IsStatusNotifierHostRegistered": dbus.Boolean(True),
                "ProtocolVersion": dbus.Int32(0),
            }

        @dbus.service.method(properties, in_signature="ssv", out_signature="")
        def Set(self, _interface, _prop, _value):
            raise dbus.exceptions.DBusException(
                "Read-only property",
                name="org.freedesktop.DBus.Error.PropertyReadOnly",
            )

        def property_value(self, prop):
            properties = self.properties_map()
            if prop in properties:
                return properties[prop]
            raise dbus.exceptions.DBusException(
                "Unknown property",
                name="org.freedesktop.DBus.Error.UnknownProperty",
            )

        @dbus.service.signal(interface, signature="s")
        def StatusNotifierItemRegistered(self, service):
            return

        @dbus.service.signal(interface, signature="s")
        def StatusNotifierItemUnregistered(self, service):
            return

        @dbus.service.signal(interface, signature="")
        def StatusNotifierHostRegistered(self):
            return

        @dbus.service.signal(interface, signature="")
        def StatusNotifierHostUnregistered(self):
            return

        @dbus.service.signal(properties, signature="sa{sv}as")
        def PropertiesChanged(self, interface_name, changed, invalidated):
            return

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    # BusName 与 Object 必须持有引用，否则服务在进入主循环前被回收
    owned = dbus.service.BusName(bus_name, bus=bus, do_not_queue=True)
    watcher = Watcher(bus)
    watcher.StatusNotifierHostRegistered()
    GLib.MainLoop().run()


def main(
    script_name: str,
    run_flow,
    verify_restart,
    after_run=None,
    prepare_environment=None,
) -> int:
    if os.environ.get("KUROBAKO_E2E_SNI_WATCHER") == "1":
        serve_status_notifier_watcher()
        return 0

    parser = argparse.ArgumentParser(
        description="Drive Kurobako through the MyGo automation socket"
    )
    parser.add_argument("app", nargs="?", help="path to an existing debug build with embedded frontend assets")
    parser.add_argument(
        "--screenshot",
        default=None,
        help="output screenshot path",
    )
    parser.add_argument(
        "--headed",
        action="store_true",
        help="run on the active desktop display instead of an isolated headless mutter compositor",
    )
    args = parser.parse_args()
    screenshot = Path(args.screenshot) if args.screenshot else default_screenshot(script_name)

    with short_temp_dir("kb-e2e-") as temp:
        temp_path = Path(temp)
        if args.app:
            app = Path(args.app).resolve()
            if not app.is_file():
                parser.error(f"app does not exist: {app}")
        else:
            root = Path(__file__).resolve().parent.parent
            output = temp_path / "build"
            subprocess.run(
                [str(root / "node_modules/.bin/mygo"), "build", "-debug",
                 "-skip-installer", "-o", str(output)],
                cwd=root,
                env={**os.environ, "CGO_ENABLED": "0"},
                check=True,
            )
            arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
            app = output / f"linux-{arch}" / "kurobako"
        socket_path = str(temp_path / "automation.sock")
        require_short_unix_socket(socket_path)
        config_home = temp_path / "config"
        config_home.mkdir()
        data_home = temp_path / "data"
        data_home.mkdir()
        env = os.environ.copy()
        env.update(
            {
                "MYGO_AUTOMATION": socket_path,
                "XDG_CONFIG_HOME": str(config_home),
                "XDG_DATA_HOME": str(data_home),
                "KUROBAKO_LOOPBACK_ONLY": "1",
            }
        )
        # Runs before the isolated bus and display start so services activated by them inherit
        # any seeded settings backend and config home.
        if prepare_environment is not None:
            prepare_environment(temp_path, env)

        with isolated_session_bus(temp_path, env):
            with status_notifier_watcher(temp_path, env):
                with isolated_display(temp_path, env, args.headed):
                    project_id, renamed, pending_viewport = launch_and_run(
                        app,
                        env,
                        socket_path,
                        temp_path / "first.log",
                        lambda automation, window, pid: run_flow(
                            automation,
                            window,
                            pid,
                            screenshot,
                        ),
                    )
                    launch_and_run(
                        app,
                        env,
                        socket_path,
                        temp_path / "second.log",
                        lambda automation, _window, _pid: verify_restart(
                            automation,
                            project_id,
                            renamed,
                            pending_viewport,
                        ),
                    )
                    if after_run is not None:
                        after_run(app, args.headed)

    print(f"screenshot: {screenshot.resolve()}")
    return 0


@contextmanager
def isolated_session_bus(temp_path: Path, env: dict):
    daemon = shutil.which("dbus-daemon")
    if not daemon:
        raise RuntimeError("desktop E2E requires dbus-daemon")

    bus_path = require_short_unix_socket(temp_path / "bus")
    runtime_dir = temp_path / "runtime"
    runtime_dir.mkdir(mode=0o700)
    # Services activated by this bus inherit its environment at startup.
    bus_env = {**env, "XDG_RUNTIME_DIR": str(runtime_dir)}
    log = (temp_path / "dbus.log").open("w")
    process = subprocess.Popen(
        [
            daemon,
            "--session",
            "--nofork",
            "--print-address=1",
            f"--address=unix:path={bus_path}",
        ],
        env=bus_env,
        stdout=subprocess.PIPE,
        stderr=log,
        text=True,
    )
    previous = os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    try:
        address = process.stdout.readline().strip()
        if not address:
            log.flush()
            raise RuntimeError(
                f"isolated D-Bus session did not start:\n"
                f"{(temp_path / 'dbus.log').read_text(errors='replace')}"
            )
        env["DBUS_SESSION_BUS_ADDRESS"] = address
        os.environ["DBUS_SESSION_BUS_ADDRESS"] = address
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


def remove_document_mount_dir(directory: Path):
    # The document portal can still be unmounting after the bus exits.
    deadline = time.monotonic() + 3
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
def status_notifier_watcher(temp_path: Path, env: dict):
    log_path = temp_path / "status-notifier-watcher.log"
    log = log_path.open("w")
    child_env = env.copy()
    child_env["KUROBAKO_E2E_SNI_WATCHER"] = "1"
    process = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve())],
        env=child_env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    try:
        wait_for_status_notifier_watcher(
            env["DBUS_SESSION_BUS_ADDRESS"],
            process,
            log_path,
        )
        yield
    finally:
        stop_process(process)
        log.close()


def wait_for_status_notifier_watcher(
    address: str,
    process: subprocess.Popen,
    log_path: Path,
):
    import dbus

    deadline = time.time() + 10
    while time.time() < deadline:
        if process.poll() is not None:
            raise RuntimeError(
                f"status notifier watcher exited early:\n"
                f"{log_path.read_text(errors='replace')}"
            )
        bus = None
        try:
            bus = dbus.bus.BusConnection(address)
            if bus.name_has_owner("org.kde.StatusNotifierWatcher"):
                return
        except dbus.DBusException:
            pass
        finally:
            if bus is not None:
                bus.close()
        time.sleep(0.05)
    raise RuntimeError("status notifier watcher did not acquire its bus name")


NULL_SINK_NAME = "kurobako-e2e-null"

PIPEWIRE_CONFIG = """
context.properties = {
    core.daemon = true
    core.name = pipewire-0
    default.clock.rate = 48000
    default.clock.quantum = 1024
}

context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.* = support/libspa-support
}

context.modules = [
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    { name = libpipewire-module-access }
    { name = libpipewire-module-metadata }
    { name = libpipewire-module-session-manager }
    { name = libpipewire-module-link-factory }
]

context.objects = [
    { factory = adapter
      args = {
        factory.name = support.null-audio-sink
        node.name = @NULL_SINK@
        node.description = "Kurobako E2E Null"
        media.class = "Audio/Sink"
        audio.position = [ FL FR ]
        monitor.channel-volumes = true
        priority.session = 1000
      }
    }
]
""".lstrip().replace("@NULL_SINK@", NULL_SINK_NAME)

PIPEWIRE_PULSE_CONFIG = """
context.properties = {}

context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.* = support/libspa-support
}

context.modules = [
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    { name = libpipewire-module-metadata }
    { name = libpipewire-module-protocol-pulse }
]

pulse.properties = {
    server.address = [ "unix:native" ]
}
""".lstrip()


@contextmanager
def isolated_audio(temp_path: Path, env: dict, runtime_dir: Path):
    commands = {
        name: shutil.which(name)
        for name in ("pipewire", "pipewire-pulse", "wireplumber", "pw-dump")
    }
    missing = [name for name, command in commands.items() if command is None]
    if missing:
        raise RuntimeError(f"headless E2E requires {', '.join(missing)}")

    pulse_dir = runtime_dir / "pulse"
    require_short_unix_socket(runtime_dir / "pipewire-0")
    require_short_unix_socket(pulse_dir / "native")
    pulse_dir.mkdir(mode=0o700)
    os.chmod(pulse_dir, 0o700)
    cookie = pulse_dir / "cookie"
    cookie.touch(mode=0o600)
    os.chmod(cookie, 0o600)

    audio_vars = {
        "PIPEWIRE_RUNTIME_DIR": str(runtime_dir),
        "PIPEWIRE_REMOTE": "pipewire-0",
        "PULSE_SERVER": f"unix:{pulse_dir / 'native'}",
        "PULSE_COOKIE": str(cookie),
        "PULSE_RUNTIME_PATH": str(pulse_dir),
    }
    env.update(audio_vars)
    audio_env = env.copy()
    state_home = temp_path / "state"
    state_home.mkdir(mode=0o700)
    cache_home = temp_path / "cache"
    cache_home.mkdir(mode=0o700)
    audio_env.update(
        {
            "XDG_STATE_HOME": str(state_home),
            "XDG_CACHE_HOME": str(cache_home),
        }
    )

    pipewire_conf = temp_path / "pipewire.conf"
    pipewire_conf.write_text(PIPEWIRE_CONFIG)
    pulse_conf = temp_path / "pipewire-pulse.conf"
    pulse_conf.write_text(PIPEWIRE_PULSE_CONFIG)

    processes = []
    logs = []
    try:
        pipewire_log_path = temp_path / "pipewire.log"
        pipewire_log = pipewire_log_path.open("w")
        logs.append(pipewire_log)
        pipewire = subprocess.Popen(
            [commands["pipewire"], "-c", str(pipewire_conf)],
            env=audio_env,
            stdout=pipewire_log,
            stderr=subprocess.STDOUT,
        )
        processes.append(pipewire)
        wait_for_pipewire(
            audio_env,
            commands["pw-dump"],
            pipewire,
            pipewire_log_path,
            has_null_sink,
            "isolated PipeWire null sink",
        )

        wireplumber_log_path = temp_path / "wireplumber.log"
        wireplumber_log = wireplumber_log_path.open("w")
        logs.append(wireplumber_log)
        wireplumber = subprocess.Popen(
            [commands["wireplumber"], "-p", "policy"],
            env=audio_env,
            stdout=wireplumber_log,
            stderr=subprocess.STDOUT,
        )
        processes.append(wireplumber)
        wait_for_pipewire(
            audio_env,
            commands["pw-dump"],
            wireplumber,
            wireplumber_log_path,
            has_default_sink,
            "isolated WirePlumber default sink",
        )

        pulse_log_path = temp_path / "pipewire-pulse.log"
        pulse_log = pulse_log_path.open("w")
        logs.append(pulse_log)
        pulse = subprocess.Popen(
            [commands["pipewire-pulse"], "-c", str(pulse_conf)],
            env=audio_env,
            stdout=pulse_log,
            stderr=subprocess.STDOUT,
        )
        processes.append(pulse)
        wait_for_audio_socket(
            pulse_dir / "native",
            pulse,
            pulse_log_path,
            "pipewire-pulse",
        )
        yield
    finally:
        for process in reversed(processes):
            stop_process(process)
        for log in logs:
            log.close()


def has_null_sink(objects) -> bool:
    return any(
        obj.get("type") == "PipeWire:Interface:Node"
        and obj.get("info", {}).get("props", {}).get("node.name") == NULL_SINK_NAME
        and obj.get("info", {}).get("props", {}).get("media.class") == "Audio/Sink"
        for obj in objects
    )


def has_default_sink(objects) -> bool:
    for obj in objects:
        if obj.get("type") != "PipeWire:Interface:Metadata":
            continue
        metadata = obj.get("metadata") or obj.get("info", {}).get("metadata") or []
        for item in metadata:
            if item.get("key") != "default.audio.sink":
                continue
            value = item.get("value")
            if isinstance(value, str):
                try:
                    value = json.loads(value)
                except json.JSONDecodeError:
                    continue
            if isinstance(value, dict) and value.get("name") == NULL_SINK_NAME:
                return True
    return False


def wait_for_pipewire(
    env: dict,
    pw_dump: str,
    process: subprocess.Popen,
    log_path: Path,
    predicate,
    label: str,
):
    deadline = time.time() + 10
    last_error = None
    while time.time() < deadline:
        if process.poll() is not None:
            raise RuntimeError(
                f"{label} exited early:\n"
                f"{log_path.read_text(errors='replace')}"
            )
        try:
            result = subprocess.run(
                [pw_dump],
                env=env,
                capture_output=True,
                text=True,
                timeout=2,
            )
            if result.returncode == 0 and predicate(json.loads(result.stdout)):
                return
            if result.returncode != 0:
                last_error = result.stderr.strip()
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as cause:
            last_error = str(cause)
        time.sleep(0.05)
    detail = f": {last_error}" if last_error else ""
    raise RuntimeError(f"{label} did not become ready{detail}")


def wait_for_audio_socket(
    path: Path,
    process: subprocess.Popen,
    log_path: Path,
    label: str,
):
    deadline = time.time() + 10
    while time.time() < deadline:
        if process.poll() is not None:
            raise RuntimeError(
                f"{label} exited early:\n"
                f"{log_path.read_text(errors='replace')}"
            )
        if path.exists():
            return
        time.sleep(0.05)
    raise RuntimeError(f"{label} socket did not appear: {path}")


@contextmanager
def isolated_display(temp_path: Path, env: dict, headed: bool):
    mutter = shutil.which("mutter")
    if headed:
        yield
        return

    if not mutter:
        raise RuntimeError("headless E2E requires mutter")

    runtime_dir = temp_path / "runtime"
    runtime_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(runtime_dir, 0o700)
    env["XDG_RUNTIME_DIR"] = str(runtime_dir)
    env["KUROBAKO_E2E_CONTENT_SIZE"] = "1280x860"

    display_name = f"kurobako-e2e-{os.getpid()}"
    wayland_sock = require_short_unix_socket(runtime_dir / display_name)
    with isolated_audio(temp_path, env, runtime_dir):
        with (temp_path / "mutter.log").open("w") as mutter_log:
            compositor = subprocess.Popen(
                [
                    mutter,
                    "--wayland",
                    "--headless",
                    "--no-x11",
                    "--virtual-monitor",
                    "1440x1000",
                    "--wayland-display",
                    display_name,
                ],
                env=env,
                stdout=mutter_log,
                stderr=subprocess.STDOUT,
            )
            try:
                deadline = time.time() + 10
                while time.time() < deadline and not wayland_sock.exists():
                    if compositor.poll() is not None:
                        mutter_log.flush()
                        raise RuntimeError(
                            f"headless mutter exited early:\n"
                            f"{(temp_path / 'mutter.log').read_text(errors='replace')}"
                        )
                    time.sleep(0.05)
                if not wayland_sock.exists():
                    raise RuntimeError(
                        f"headless Wayland socket did not appear: {wayland_sock}"
                    )
                env["WAYLAND_DISPLAY"] = display_name
                env["GDK_BACKEND"] = "wayland"
                env["WEBKIT_DISABLE_DMABUF_RENDERER"] = "1"
                env.pop("DISPLAY", None)
                yield
            finally:
                stop_process(compositor)


def launch_and_run(app: Path, env, socket_path: str, log_path: Path, run):
    with log_path.open("w") as log:
        process = subprocess.Popen(
            [str(app)],
            cwd=app.parent,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        automation = None
        try:
            wait_for_socket(socket_path, process, 15)
            window = first_window_id(socket_path)
            automation = Automation(socket_path, window)
            result = run(automation, window, process.pid)
            wait_for_exit(process)
            return result
        except Exception:
            log.flush()
            print(log_path.read_text(errors="replace"), file=sys.stderr)
            raise
        finally:
            if automation is not None:
                try:
                    automation.close()
                except OSError:
                    pass
            stop_process(process)


def wait_for_exit(process: subprocess.Popen, timeout: float = 10):
    deadline = time.monotonic() + timeout
    while process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    if process.poll() is None:
        raise AssertionError("application did not exit after the quit action")
    if process.returncode != 0:
        raise AssertionError(f"application exited with status {process.returncode}")


def stop_process(process: subprocess.Popen):
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=3)


def restore_from_tray(pid: int, automation: Automation):
    try:
        import dbus
    except ImportError as cause:
        raise AssertionError(
            "tray restoration requires python3-dbus and a session bus"
        ) from cause

    bus = dbus.SessionBus()
    dbus_object = bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus")
    service = None
    for name in bus.list_names():
        name = str(name)
        if not name.startswith(":"):
            continue
        try:
            owner = dbus_object.GetConnectionUnixProcessID(
                name,
                dbus_interface="org.freedesktop.DBus",
            )
        except dbus.DBusException:
            continue
        if owner == pid:
            service = name
            break
    if service is None:
        raise AssertionError("application has no session bus connection")

    watcher = bus.get_object(
        "org.kde.StatusNotifierWatcher",
        "/StatusNotifierWatcher",
    )
    watcher_props = dbus.Interface(watcher, "org.freedesktop.DBus.Properties")
    registered = [
        str(item)
        for item in watcher_props.Get(
            "org.kde.StatusNotifierWatcher",
            "RegisteredStatusNotifierItems",
        )
    ]

    item = None
    for path in (value for value in registered if value.startswith("/")):
        try:
            properties = dbus.Interface(
                bus.get_object(service, path),
                "org.freedesktop.DBus.Properties",
            ).GetAll("org.kde.StatusNotifierItem")
        except dbus.DBusException:
            continue
        if str(properties.get("Id", "")).startswith(f"mygo-{pid}-"):
            item = properties
            break
    if item is None:
        raise AssertionError("application tray item is not registered")

    menu = bus.get_object(service, str(item["Menu"]))
    menu_interface = dbus.Interface(menu, "com.canonical.dbusmenu")
    _, layout = menu_interface.GetLayout(0, -1, [])
    target = find_menu_item(layout, "显示 Kurobako")
    if target is None:
        raise AssertionError("tray menu has no window restore item")
    menu_interface.Event(
        target,
        "clicked",
        dbus.UInt32(0, variant_level=1),
        0,
    )


def find_menu_item(node, label: str):
    item_id, properties, children = node
    if str(properties.get("label", "")) == label:
        return item_id
    for child in children:
        found = find_menu_item(child, label)
        if found is not None:
            return found
    return None


def pan_canvas(automation: Automation, dx: int, dy: int):
    automation.eval(
        f"""
        const pane = document.querySelector('.react-flow__pane');
        const rect = pane.getBoundingClientRect();
        const x = rect.left + rect.width * 0.52;
        const y = rect.top + rect.height * 0.5;
        const base = {{
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: 1,
        }};
        pane.dispatchEvent(
          new MouseEvent('mousedown', {{...base, clientX: x, clientY: y}})
        );
        window.dispatchEvent(
          new MouseEvent('mousemove', {{
            ...base,
            clientX: x + {dx},
            clientY: y + {dy},
          }})
        );
        window.dispatchEvent(
          new MouseEvent('mouseup', {{
            ...base,
            clientX: x + {dx},
            clientY: y + {dy},
            buttons: 0,
          }})
        );
        return true;
        """
    )


def set_input(
    automation: Automation,
    test_id: str,
    value: str,
    follow_up: str = "",
):
    automation.eval(
        f"""
        const input = document.querySelector('[data-testid="{test_id}"]');
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value'
        ).set;
        setter.call(input, {json.dumps(value)});
        input.dispatchEvent(new Event('input', {{bubbles: true}}));
        {follow_up}
        return true;
        """
    )


def wait_for_saved(automation: Automation):
    wait_for(
        automation,
        "const status = document.querySelector('[data-testid=\"save-status\"]'); "
        "return status?.dataset.state === 'saved';",
        "saved state",
    )


def read_viewport(automation: Automation, deadline=None):
    value = automation.eval(
        """
        const workspace = document.querySelector('[data-testid="workspace"]');
        return {
          x: Number(workspace.dataset.viewportX),
          y: Number(workspace.dataset.viewportY),
          zoom: Number(workspace.dataset.viewportZoom),
        };
        """,
        deadline=deadline,
    )
    return (value["x"], value["y"], value["zoom"])


def assert_viewport(got, want, label: str):
    if len(got) != 3 or len(want) != 3:
        raise AssertionError(f"{label} has an invalid shape")
    for actual, expected in zip(got, want):
        if abs(actual - expected) > 0.01:
            raise AssertionError(f"{label} = {got}, want {want}")


def window_visible(automation: Automation, deadline=None):
    windows = automation.call("windows", deadline=deadline)["windows"]
    for window in windows:
        if window["id"] == automation.window:
            return window["visible"]
    return None


def wait_for(automation: Automation, script: str, label: str, condition=None, deadline=None):
    if deadline is None:
        deadline = time.monotonic() + 10
    last_error = None
    while time.monotonic() < deadline:
        try:
            value = condition() if condition else automation.eval(
                script, deadline=deadline
            )
            if value:
                return
        except Exception as cause:
            last_error = cause
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.1, remaining))
    detail = f": {last_error}" if last_error else ""
    raise AssertionError(f"timed out waiting for {label}{detail}")


def wait_for_socket(socket_path: str, process: subprocess.Popen, timeout: float):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            raise AssertionError(
                f"application exited before opening the automation socket "
                f"with status {process.returncode}"
            )
        if os.path.exists(socket_path):
            try:
                probe = socket.socket(socket.AF_UNIX)
                probe.connect(socket_path)
                probe.close()
                return
            except OSError:
                pass
        time.sleep(0.05)
    raise AssertionError(f"automation socket did not appear: {socket_path}")


def first_window_id(socket_path: str):
    deadline = time.time() + 10
    last_error = None
    while time.time() < deadline:
        client = None
        try:
            client = Automation(socket_path, window=0)
            windows = client.call("windows")["windows"]
            if windows:
                return windows[0]["id"]
        except Exception as cause:
            last_error = cause
        finally:
            if client is not None:
                client.close()
        time.sleep(0.1)
    raise AssertionError(f"application did not expose a window: {last_error}")



def close_config(automation):
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]')"
        "?.dispatchEvent(new KeyboardEvent('keydown',{"
        "key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration close",
    )


if __name__ == "__main__":
    serve_status_notifier_watcher()
