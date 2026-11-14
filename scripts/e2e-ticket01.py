#!/usr/bin/env python3

import argparse
import base64
from contextlib import contextmanager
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
    def __init__(self, socket_path: str, window: int):
        self.window = window
        self.next_id = 0
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(15.0)
        self.sock.connect(socket_path)
        self.stream = self.sock.makefile("rwb", buffering=0)

    def call(self, method: str, params=None):
        self.next_id += 1
        request = {"id": self.next_id, "method": method}
        if params is not None:
            request["params"] = params
        self.stream.write((json.dumps(request) + "\n").encode())
        answer = json.loads(self.stream.readline())
        if "error" in answer:
            raise RuntimeError(f"{method}: {answer['error']}")
        return answer["result"]

    def eval(self, script: str):
        return self.call("eval", {"window": self.window, "script": script})["value"]

    def menu(self, *path: str):
        return self.call("menu", {"window": self.window, "path": list(path)})

    def close(self):
        self.stream.close()
        self.sock.close()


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


def main(script_name: str = "ticket01", after_run=None) -> int:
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

    with tempfile.TemporaryDirectory(prefix="kurobako-e2e-") as temp:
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
                check=True,
            )
            arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
            app = output / f"linux-{arch}" / "kurobako"
        socket_path = str(temp_path / "automation.sock")
        config_home = temp_path / "config"
        config_home.mkdir()
        env = os.environ.copy()
        env.update(
            {
                "MYGO_AUTOMATION": socket_path,
                "XDG_CONFIG_HOME": str(config_home),
            }
        )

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

    log = (temp_path / "dbus.log").open("w")
    process = subprocess.Popen(
        [daemon, "--session", "--nofork", "--print-address=1"],
        env=env,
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
    runtime_dir.mkdir(mode=0o700)
    os.chmod(runtime_dir, 0o700)
    env["XDG_RUNTIME_DIR"] = str(runtime_dir)
    env["KUROBAKO_E2E_CONTENT_SIZE"] = "1280x860"

    display_name = f"kurobako-e2e-{os.getpid()}"
    wayland_sock = runtime_dir / display_name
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


def wait_for_exit(process: subprocess.Popen):
    deadline = time.time() + 10
    while process.poll() is None and time.time() < deadline:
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


def run_flow(automation: Automation, window: int, pid: int, screenshot: Path):
    project_name = f"E2E 项目 {time.strftime('%H%M%S')}"
    project_id = create_project(automation, project_name)
    initial = read_viewport(automation)
    assert_viewport(initial, (0.0, 0.0, 1.0), "initial viewport")
    verify_task_popover(automation)

    renamed = f"{project_name} 已重命名"
    set_input(automation, "project-name", renamed)
    automation.eval(
        "document.querySelector('[data-testid=\"project-name\"]').blur(); return true;"
    )
    wait_for_saved(automation)

    verify_concurrent_saves(automation, project_id, project_name)
    verify_save_retry(automation, project_id, project_name)

    pan_canvas(automation, 160, 90)
    wait_for(
        automation,
        "const w = document.querySelector('[data-testid=\"workspace\"]'); "
        "return Math.abs(Number(w.dataset.viewportX)) > 100 && "
        "Math.abs(Number(w.dataset.viewportY)) > 50;",
        "canvas pan",
    )

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-in\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) > 1.1;",
        "canvas zoom",
    )
    wait_for_saved(automation)
    saved_viewport = read_viewport(automation)
    assert saved_viewport != initial, "pan and zoom did not change the viewport"
    verify_zoom_controls(automation)

    renamed = f"{project_name} 绑定更新"
    automation.eval(
        f"await window.mygo.call('Projects.RenameProject', {json.dumps(project_id)}, "
        f"{json.dumps(renamed)}); return true;"
    )
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"project-name\"]').value === "
        f"{json.dumps(renamed)};",
        "resourceChanged name synchronization",
    )
    saved_viewport = (235.0, -87.0, 1.4)
    automation.eval(
        f"await window.mygo.call('Projects.UpdateViewport', {json.dumps(project_id)}, "
        "{x: 235, y: -87, zoom: 1.4}); return true;"
    )
    wait_for(
        automation,
        "return true;",
        "resourceChanged viewport synchronization",
        condition=lambda: all(
            abs(actual - expected) < 0.01
            for actual, expected in zip(read_viewport(automation), saved_viewport)
        ),
    )
    wait_for(
        automation,
        "return document.querySelector('.react-flow__viewport').style.transform === "
        "'translate(235px, -87px) scale(1.4)';",
        "ReactFlow viewport synchronization",
    )
    wait_for_saved(automation)

    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(
        automation,
        "return false;",
        "window hide",
        condition=lambda: window_visible(automation) is False,
    )
    assert automation.call("windows")["windows"], "window disappeared instead of hiding"

    restore_from_tray(pid, automation)
    wait_for(
        automation,
        "return true;",
        "window restore",
        condition=lambda: window_visible(automation) is True,
    )

    automation.eval(
        "document.querySelector('[data-testid=\"back-to-projects\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"project-list\"]')",
        "project list after returning",
    )
    project_card = automation.eval(
        f"""
        const card=document.querySelector(
          '[data-testid="project-card-{project_id}"]'
        );
        if(!card)throw new Error('missing project card');
        const cover=card.querySelector('.project-card-cover');
        const coverBounds=cover?.getBoundingClientRect();
        return {{
          cards:document.querySelectorAll('.project-grid .project-card').length,
          cover:!cover
            ? null
            : {{
                placeholder:cover.classList.contains(
                  'project-card-cover-placeholder'
                ),
                ratio:coverBounds.height
                  ? coverBounds.width/coverBounds.height
                  : 0,
              }},
          meta:card.querySelector('.project-card-meta')?.textContent.trim() ?? '',
        }}
        """
    )
    assert project_card["cards"] >= 1, project_card
    assert project_card["cover"] is not None, project_card
    assert project_card["cover"]["placeholder"], project_card
    assert abs(project_card["cover"]["ratio"] - 16 / 9) < 0.03, project_card
    assert project_card["meta"].endswith("节点 · 0 素材"), project_card

    card_renamed = f"{renamed} 卡片重命名"
    automation.eval(
        f"""
        document.querySelector(
          '[data-testid="rename-project-{project_id}"]'
        ).click();
        return true
        """
    )
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=\"rename-project-input-{project_id}\"]')",
        "inline project rename input",
    )
    automation.eval(
        f"""
        const input=document.querySelector(
          '[data-testid="rename-project-input-{project_id}"]'
        );
        const setter=Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value'
        ).set;
        setter.call(input,{json.dumps(card_renamed)});
        input.dispatchEvent(new Event('input',{{bubbles:true}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        input.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Enter',code:'Enter',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=\"rename-project-input-{project_id}\"]') && "
        f"document.querySelector("
        f"'[data-testid=\"project-card-{project_id}\"] .project-card-title')"
        f"?.textContent.trim()==={json.dumps(card_renamed)}",
        "inline project rename",
    )
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=workspace]')"
    ), "inline rename entered the canvas"
    stored_card_name = automation.eval(
        f"return (await window.mygo.call("
        f"'Projects.GetProject',{json.dumps(project_id)})).name"
    )
    assert stored_card_name == card_renamed, stored_card_name
    renamed = card_renamed
    home_layout = automation.eval(
        f"""
        const button=document.querySelector(
          '[data-testid=new-project-button]'
        ).getBoundingClientRect();
        const card=document.querySelector(
          '[data-testid="project-card-{project_id}"]'
        ).getBoundingClientRect();
        return {{
          buttonWidth:button.width,
          buttonHeight:button.height,
          cardLeft:card.left,
          cardTop:card.top,
          viewportWidth:innerWidth,
          viewportHeight:innerHeight,
        }}
        """
    )
    assert home_layout["viewportWidth"] == 1280, home_layout
    assert home_layout["viewportHeight"] == 860, home_layout
    assert 32 <= home_layout["buttonHeight"] <= 34, home_layout
    assert 75 <= home_layout["buttonWidth"] <= 95, home_layout
    assert abs(home_layout["cardLeft"] - 34) < 1, home_layout
    assert abs(home_layout["cardTop"] - 83) < 1, home_layout
    capture_scene(
        automation,
        window,
        "kurobako-scene-01-projects.png",
    )

    automation.eval(
        f"document.querySelector('[data-testid=\"project-card-{project_id}\"]')"
        ".click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"workspace\"]')",
        "reopened workspace",
    )
    wait_for_saved(automation)

    reopened_name = automation.eval(
        "return document.querySelector('[data-testid=\"project-name\"]').value;"
    )
    assert reopened_name == renamed, f"reopened name = {reopened_name!r}"
    assert_viewport(
        read_viewport(automation),
        saved_viewport,
        "reopened viewport",
    )

    capture_window(automation, window, screenshot)

    pan_canvas(automation, 64, 32)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"save-status\"]')"
        ".dataset.state === 'pending';",
        "pending viewport before quit",
    )
    pending_viewport = read_viewport(automation)
    assert_viewport(
        pending_viewport,
        (
            saved_viewport[0] + 64,
            saved_viewport[1] + 32,
            saved_viewport[2],
        ),
        "viewport before quit",
    )

    automation.menu("文件", "退出 Kurobako")
    return project_id, renamed, pending_viewport


def verify_task_popover(automation: Automation):
    layout = automation.eval(
        """
        const project = document.querySelector('.project-hud').getBoundingClientRect();
        const task = document.querySelector('[data-testid="task-list-trigger"]').getBoundingClientRect();
        const style = getComputedStyle(document.querySelector('.project-hud'));
        return {
          projectTop: project.top,
          projectLeft: project.left,
          paddingTop: style.paddingTop,
          paddingLeft: style.paddingLeft,
          taskRight: task.right,
          viewportWidth: innerWidth,
        };
        """
    )
    assert abs(layout["projectTop"] - 16) < 2, f"HUD top = {layout['projectTop']}"
    assert abs(layout["projectLeft"] - 18) < 2, f"HUD left = {layout['projectLeft']}"
    assert abs(layout["taskRight"] - (layout["viewportWidth"] - 18)) < 2, (
        f"task HUD right = {layout['taskRight']}"
    )
    assert layout["paddingTop"] == "6px", layout
    assert layout["paddingLeft"] == "14px", layout

    automation.eval(
        "document.querySelector('[data-testid=\"task-list-trigger\"]').click(); return true;"
    )
    wait_for(
        automation,
        "const popover = document.querySelector('[data-testid=\"task-list-popover\"]'); "
        "return !!popover && popover.textContent.includes('暂无任务记录') && "
        "popover.textContent.includes('生成任务列表将在下一阶段接入') && "
        "popover.getBoundingClientRect().width > 0;",
        "task list empty popover",
    )
    automation.eval(
        "document.querySelector('[data-testid=\"task-list-trigger\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=\"task-list-popover\"]');",
        "task list popover close",
    )


def verify_zoom_controls(automation: Automation):
    before = read_viewport(automation)
    automation.eval(
        "document.querySelector('[data-testid=\"zoom-out\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=\"workspace\"]')"
        f".dataset.viewportZoom) < {before[2] - 0.02};",
        "zoom out control",
    )
    wait_for_saved(automation)

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-level\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) - 1) < 0.01;",
        "zoom level reset",
    )
    wait_for_saved(automation)
    readout = automation.eval(
        "return document.querySelector('[data-testid=\"zoom-level\"]').textContent.trim();"
    )
    assert readout == "100%", f"zoom readout = {readout!r}"

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-in\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) > 1.1;",
        "zoom in before fit",
    )
    wait_for_saved(automation)

    placement = automation.eval(
        """
        const rect = document.querySelector('[data-testid="canvas-zoom-controls"]').getBoundingClientRect();
        return {left: rect.left, bottom: rect.bottom, height: innerHeight};
        """
    )
    assert placement["left"] < 220, f"zoom bar left = {placement['left']}"
    assert placement["bottom"] > placement["height"] - 120, (
        f"zoom bar bottom = {placement['bottom']}"
    )

    fit_before = read_viewport(automation)
    automation.eval(
        "document.querySelector('[data-testid=\"zoom-fit\"]').click(); return true;"
    )
    time.sleep(0.35)
    assert_viewport(read_viewport(automation), fit_before, "fit view on empty canvas")

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-level\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) - 1) < 0.01;",
        "zoom level after fit",
    )
    wait_for_saved(automation)


def verify_save_retry(automation: Automation, project_id: str, name: str):
    set_input(automation, "project-name", "")
    automation.eval(
        "document.querySelector('[data-testid=\"project-name\"]').blur(); return true;"
    )
    wait_for(
        automation,
        "const status = document.querySelector('[data-testid=\"save-status\"]'); "
        "return status?.dataset.state === 'error' && "
        "!!document.querySelector('[data-testid=\"retry-save\"]');",
        "save error with retry",
    )

    retried = f"{name} 重试成功"
    set_input(
        automation,
        "project-name",
        retried,
        "document.querySelector('[data-testid=\"retry-save\"]').click();",
    )
    wait_for_saved(automation)
    stored = automation.eval(
        f"return (await window.mygo.call('Projects.GetProject', {json.dumps(project_id)})).name;"
    )
    assert stored == retried, f"retried name = {stored!r}, want {retried!r}"


def verify_concurrent_saves(automation: Automation, project_id: str, name: str):
    automation.eval(
        """
        const handler = window.webkit.messageHandlers.mygo;
        const original = handler.postMessage;
        window.e2eSave = {handler, original, releases: [], calls: []};
        handler.postMessage = function(message) {
          const payload = JSON.parse(message.slice(message.indexOf('{')));
          if (payload.m === 'Projects.RenameProject') {
            window.e2eSave.calls.push(payload.a[1]);
            window.e2eSave.releases.push(() => original.call(handler, message));
            return;
          }
          return original.call(handler, message);
        };
        return true;
        """
    )
    first = f"{name} 保存中"
    latest = f"{name} 最新输入"
    try:
        set_input(automation, "project-name", first)
        automation.eval(
            "window.e2eSave.first = window.kurobakoFlushPending(); return true;"
        )
        wait_for(automation, "return window.e2eSave.releases.length === 1;", "held rename response")
        set_input(automation, "project-name", latest)
        automation.eval("window.e2eSave.releases.shift()(); return true;")
        wait_for(automation, "return window.e2eSave.releases.length === 1;", "latest rename request")
        actual = automation.eval(
            "return document.querySelector('[data-testid=\"project-name\"]').value;"
        )
        assert actual == latest, f"input during save = {actual!r}, want {latest!r}"
        automation.eval(
            "window.e2eSave.concurrent = Promise.all([window.e2eSave.first, "
            "window.kurobakoFlushPending(), window.kurobakoFlushPending()])"
            ".then(() => { window.e2eSave.done = true; }); "
            "window.e2eSave.releases.shift()(); return true;"
        )
        wait_for(automation, "return window.e2eSave.done === true;", "concurrent flush completion")
        wait_for_saved(automation)
        stored = automation.eval(
            f"return (await window.mygo.call('Projects.GetProject', {json.dumps(project_id)})).name;"
        )
        assert stored == latest, f"stored concurrent name = {stored!r}, want {latest!r}"
        calls = automation.eval("return window.e2eSave.calls;")
        assert calls == [first, latest], f"rename calls = {calls!r}"
    finally:
        automation.eval(
            "window.e2eSave.handler.postMessage = window.e2eSave.original; "
            "window.e2eSave.releases.forEach(resolve => resolve()); "
            "delete window.e2eSave; return true;"
        )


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


def verify_restart(automation: Automation, project_id: str, name: str, viewport):
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=\"project-card-{project_id}\"]')",
        "persisted project after restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=\"project-card-{project_id}\"]')"
        ".click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"workspace\"]')",
        "reopened workspace after restart",
    )
    wait_for_saved(automation)
    reopened_name = automation.eval(
        "return document.querySelector('[data-testid=\"project-name\"]').value;"
    )
    assert reopened_name == name, f"name after restart = {reopened_name!r}"
    assert_viewport(read_viewport(automation), viewport, "viewport after restart")
    automation.menu("文件", "退出 Kurobako")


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


def read_viewport(automation: Automation):
    value = automation.eval(
        """
        const workspace = document.querySelector('[data-testid="workspace"]');
        return {
          x: Number(workspace.dataset.viewportX),
          y: Number(workspace.dataset.viewportY),
          zoom: Number(workspace.dataset.viewportZoom),
        };
        """
    )
    return (value["x"], value["y"], value["zoom"])


def assert_viewport(got, want, label: str):
    if len(got) != 3 or len(want) != 3:
        raise AssertionError(f"{label} has an invalid shape")
    for actual, expected in zip(got, want):
        if abs(actual - expected) > 0.01:
            raise AssertionError(f"{label} = {got}, want {want}")


def window_visible(automation: Automation):
    windows = automation.call("windows")["windows"]
    for window in windows:
        if window["id"] == automation.window:
            return window["visible"]
    return None


def wait_for(automation: Automation, script: str, label: str, condition=None):
    deadline = time.time() + 10
    last_error = None
    while time.time() < deadline:
        try:
            value = condition() if condition else automation.eval(script)
            if value:
                return
        except Exception as cause:
            last_error = cause
        time.sleep(0.1)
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


if __name__ == "__main__":
    raise SystemExit(main())
