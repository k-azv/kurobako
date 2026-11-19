#!/usr/bin/env python3
"""Validate per-data-directory single-instance ownership in a headless session."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from e2e_harness import (
    Automation,
    first_window_id,
    isolated_display,
    isolated_session_bus,
    status_notifier_watcher,
    stop_process,
    wait_for,
    wait_for_exit,
    wait_for_socket,
    window_visible,
)


def start_app(app: Path, env: dict, socket_path: Path, log_path: Path):
    log = log_path.open("w")
    process = subprocess.Popen(
        [str(app)],
        cwd=app.parent,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    try:
        wait_for_socket(str(socket_path), process, 20)
        window = first_window_id(str(socket_path))
        automation = Automation(str(socket_path), window)
        wait_for(
            automation,
            "return !!document.querySelector('[data-testid=project-list]')",
            "project list",
        )
        return process, automation, log
    except Exception:
        stop_process(process)
        log.close()
        print(log_path.read_text(errors="replace"), file=sys.stderr)
        raise


def stop_app(process: subprocess.Popen, automation: Automation, log):
    try:
        automation.menu("文件", "退出 Kurobako")
        wait_for_exit(process)
    finally:
        automation.close()
        stop_process(process)
        log.close()


def app_env(base_env: dict, config_home: Path, data_home: Path, socket_path: Path):
    config_home.mkdir(parents=True, exist_ok=True)
    data_home.mkdir(parents=True, exist_ok=True)
    env = base_env.copy()
    env["XDG_CONFIG_HOME"] = str(config_home)
    env["XDG_DATA_HOME"] = str(data_home)
    env["MYGO_AUTOMATION"] = str(socket_path)
    return env


def database_path(config_home: Path) -> Path:
    return config_home / "Kurobako" / "kurobako.db"


def verify_activation(app: Path, temp: Path, env: dict):
    config = temp / "activation-config"
    data = temp / "activation-data"
    first_socket = temp / "activation-first.sock"
    second_socket = temp / "activation-second.sock"
    first_env = app_env(env, config, data, first_socket)
    first, automation, first_log = start_app(
        app, first_env, first_socket, temp / "activation-first.log"
    )
    try:
        if not database_path(config).is_file():
            raise AssertionError("first instance did not create its database")
        automation.eval("await window.mygo.window.close(); return true;")
        wait_for(
            automation,
            "return false;",
            "first window hidden",
            condition=lambda: window_visible(automation) is False,
        )

        second_env = app_env(env, config, data, second_socket)
        with (temp / "activation-second.log").open("w") as second_log:
            second = subprocess.Popen(
                [str(app)],
                cwd=app.parent,
                env=second_env,
                stdout=second_log,
                stderr=subprocess.STDOUT,
            )
            try:
                wait_for_exit(second)
            finally:
                stop_process(second)
        if second.returncode != 0:
            raise AssertionError(
                f"second instance exited with status {second.returncode}"
            )
        if first.poll() is not None:
            raise AssertionError("second instance replaced the running first instance")
        wait_for(
            automation,
            "return true;",
            "first window activated",
            condition=lambda: window_visible(automation) is True,
        )
    finally:
        stop_app(first, automation, first_log)


def verify_fail_closed(app: Path, temp: Path, env: dict):
    config = temp / "fail-closed-config"
    data = temp / "fail-closed-data"
    data_dir = config / "Kurobako"
    data_dir.mkdir(parents=True)
    lock_path = data_dir / "kurobako.lock"
    lock_path.write_bytes(b"locked")
    os.chmod(lock_path, 0o400)
    socket_path = temp / "fail-closed.sock"
    fail_env = app_env(env, config, data, socket_path)
    log_path = temp / "fail-closed.log"
    with log_path.open("w") as log:
        process = subprocess.Popen(
            [str(app)],
            cwd=app.parent,
            env=fail_env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        deadline = time.time() + 20
        while process.poll() is None and time.time() < deadline:
            time.sleep(0.05)
        if process.poll() is None:
            stop_process(process)
            raise AssertionError("fail-closed startup did not exit")
        if process.returncode == 0:
            raise AssertionError("fail-closed startup exited successfully")
    if database_path(config).exists():
        raise AssertionError("fail-closed startup created a database")


def verify_isolated_data_directories(app: Path, temp: Path, env: dict):
    first_config = temp / "isolated-first-config"
    first_data = temp / "isolated-first-data"
    first_socket = temp / "isolated-first.sock"
    second_config = temp / "isolated-second-config"
    second_data = temp / "isolated-second-data"
    second_socket = temp / "isolated-second.sock"
    first, first_automation, first_log = start_app(
        app,
        app_env(env, first_config, first_data, first_socket),
        first_socket,
        temp / "isolated-first.log",
    )
    try:
        second, second_automation, second_log = start_app(
            app,
            app_env(env, second_config, second_data, second_socket),
            second_socket,
            temp / "isolated-second.log",
        )
        try:
            if first.poll() is not None or second.poll() is not None:
                raise AssertionError("one isolated instance exited early")
            if not database_path(first_config).is_file():
                raise AssertionError("first isolated instance has no database")
            if not database_path(second_config).is_file():
                raise AssertionError("second isolated instance has no database")
            if database_path(first_config) == database_path(second_config):
                raise AssertionError("isolated instances share a database")
        finally:
            stop_app(second, second_automation, second_log)
    finally:
        stop_app(first, first_automation, first_log)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("app")
    args = parser.parse_args()
    app = Path(args.app).resolve()
    if not app.is_file():
        parser.error(f"app does not exist: {app}")
    for command in ("mutter", "dbus-daemon"):
        if not shutil.which(command):
            raise RuntimeError(f"single-instance E2E requires {command}")

    with tempfile.TemporaryDirectory(prefix="kurobako-single-instance-") as temp:
        temp_path = Path(temp)
        env = os.environ.copy()
        with isolated_session_bus(temp_path, env):
            with status_notifier_watcher(temp_path, env):
                with isolated_display(temp_path, env, False):
                    verify_activation(app, temp_path, env)
                    verify_fail_closed(app, temp_path, env)
                    verify_isolated_data_directories(app, temp_path, env)
    print("single-instance E2E: ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
