#!/usr/bin/env python3
"""Validate per-data-directory single-instance ownership in a headless session."""

import argparse
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

from e2e_harness import (
    Automation,
    assert_viewport,
    first_window_id,
    isolated_display,
    isolated_session_bus,
    pan_canvas,
    read_viewport,
    require_short_unix_socket,
    status_notifier_watcher,
    stop_process,
    wait_for,
    wait_for_exit,
    wait_for_socket,
    wait_for_saved,
    window_visible,
)


def start_app(app: Path, env: dict, socket_path: Path, log_path: Path):
    require_short_unix_socket(socket_path)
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
        if process.poll() is None:
            try:
                automation.menu("文件", "退出 Kurobako")
                wait_for_exit(process, timeout=5)
            except Exception:
                pass
    finally:
        try:
            automation.close()
        except OSError:
            pass
        stop_process(process)
        log.close()


def app_env(base_env: dict, config_home: Path, data_home: Path, socket_path: Path):
    config_home.mkdir(parents=True, exist_ok=True)
    data_home.mkdir(parents=True, exist_ok=True)
    env = base_env.copy()
    env["XDG_CONFIG_HOME"] = str(config_home)
    env["XDG_DATA_HOME"] = str(data_home)
    env["MYGO_AUTOMATION"] = str(socket_path)
    env["KUROBAKO_LOOPBACK_ONLY"] = "1"
    return env


def database_path(config_home: Path) -> Path:
    return config_home / "Kurobako" / "kurobako.db"


def check_deadline(deadline):
    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError("single-instance E2E deadline exceeded")


def read_database_viewport(db_path: Path, project_id: str, deadline=None):
    def remaining():
        if deadline is None:
            return 1.0
        value = deadline - time.monotonic()
        if value <= 0:
            raise TimeoutError("SQLite read deadline exceeded")
        return value

    try:
        connection = sqlite3.connect(
            f"file:{db_path}?mode=ro", uri=True, timeout=remaining()
        )
    except sqlite3.Error as cause:
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("SQLite read deadline exceeded") from cause
        raise
    try:
        check_deadline(deadline)
        if deadline is not None:
            connection.set_progress_handler(
                lambda: int(time.monotonic() >= deadline), 100
            )
        busy_milliseconds = max(0, int(remaining() * 1000))
        connection.execute(f"PRAGMA busy_timeout = {busy_milliseconds}")
        check_deadline(deadline)
        cursor = connection.execute(
            "SELECT viewport_x, viewport_y, viewport_zoom "
            "FROM projects WHERE id=?",
            (project_id,),
        )
        check_deadline(deadline)
        row = cursor.fetchone()
        check_deadline(deadline)
    except sqlite3.Error as cause:
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("SQLite read deadline exceeded") from cause
        raise
    finally:
        connection.close()
    if row is None:
        raise AssertionError(f"database has no project {project_id}")
    return tuple(float(value) for value in row)


def _recover_exit_state(socket_path: Path, window: int, deadline):
    automation = Automation(str(socket_path), window, deadline=deadline)
    errors = []
    try:
        try:
            automation.eval(
                "window.__exitFlush.release?.(); return true;", deadline=deadline
            )
        except Exception as cause:
            errors.append(("release exit gate", cause))
        try:
            restore_page_wrappers(automation, deadline)
        except Exception as cause:
            errors.append(("restore page wrappers", cause))
    finally:
        automation.close()
    if errors:
        detail = "; ".join(f"{label}: {error}" for label, error in errors)
        raise RuntimeError(f"exit gate recovery failed: {detail}") from errors[0][1]


def wait_for_log(path: Path, marker: str, process: subprocess.Popen):
    deadline = time.time() + 5
    while time.time() < deadline:
        if path.is_file():
            contents = path.read_text(errors="replace")
            for line in contents.splitlines():
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if (
                    isinstance(event, dict)
                    and event.get("message") == "flush pending before quit"
                    and marker in str(event.get("error", ""))
                ):
                    return
        if process.poll() is not None:
            raise AssertionError(
                f"application exited before logging rejected flush {marker}"
            )
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for rejected flush {marker}")


def restore_page_wrappers(automation: Automation, deadline):
    automation.eval(
        """
        try {
          window.__exitFlush?.release?.();
          if (window.__kurobakoOriginalFlush) {
            window.kurobakoFlushPending = window.__kurobakoOriginalFlush;
          }
          if (window.__realSetTimeout) {
            window.setTimeout = window.__realSetTimeout;
            window.clearTimeout = window.__realClearTimeout;
          }
          window.__kurobakoUnsubscribe?.();
        } catch (_) {}
        return true;
        """,
        deadline=deadline,
    )


def _create_persisted_workspace(automation: Automation, config: Path):
    if not database_path(config).is_file():
        raise AssertionError("first instance did not create its database")
    automation.eval(
        """
        (() => {
          window.__kurobakoEvents = [];
          window.__kurobakoUnsubscribe = window.mygo.on(
            'resourceChanged',
            (change) => window.__kurobakoEvents.push(change)
          );
          return true;
        })()
        """
    )
    persisted = automation.eval(
        """
        (async () => {
          const project = await window.mygo.call(
            'Projects.CreateProject', '单实例持久化'
          );
          const canvasNode = await window.mygo.call(
            'Projects.CreateCanvasNode', project.id, 'text', 24, 32
          );
          const node = await window.mygo.call('Nodes.GetNode', canvasNode.node.id);
          const canvas = await window.mygo.call('Projects.GetCanvas', project.id);
          const projectRead = await window.mygo.call(
            'Projects.GetProject', project.id
          );
          const tasks = await window.mygo.call(
            'Generation.ListProjectTasks', project.id
          );
          let missingTaskRejected = false;
          try {
            await window.mygo.call('Generation.GetTask', 'missing-task');
          } catch (error) {
            if (!(error instanceof Error && error.name === 'CallError')) {
              throw new Error(
                'Generation.GetTask did not reject with CallError'
              );
            }
            if (error.method !== 'Generation.GetTask') {
              throw new Error(
                `Generation.GetTask CallError method = ${error.method}`
              );
            }
            if (
              typeof error.message !== 'string' ||
              error.message.trim() === ''
            ) {
              throw new Error('Generation.GetTask CallError message is empty');
            }
            if (!error.message.includes('task not found')) {
              throw new Error(
                `Generation.GetTask CallError message = ${error.message}`
              );
            }
            missingTaskRejected = true;
          }
          let submitRejected = false;
          try {
            await window.mygo.call('Nodes.SubmitNodeTask', canvasNode.node.id);
          } catch (error) {
            if (!(error instanceof Error && error.name === 'CallError')) {
              throw new Error(
                'Nodes.SubmitNodeTask did not reject with CallError'
              );
            }
            if (error.method !== 'Nodes.SubmitNodeTask') {
              throw new Error(
                `Nodes.SubmitNodeTask CallError method = ${error.method}`
              );
            }
            if (
              typeof error.message !== 'string' ||
              error.message.trim() === ''
            ) {
              throw new Error(
                'Nodes.SubmitNodeTask CallError message is empty'
              );
            }
            submitRejected = true;
          }
          return {
            project: project.id,
            node: node.id,
            canvasNode: canvas.nodes[0].node.id,
            projectRead: projectRead.id,
            taskCount: tasks.length,
            missingTaskRejected,
            submitRejected
          };
        })()
        """
    )
    if (
        persisted["node"] != persisted["canvasNode"]
        or persisted["projectRead"] != persisted["project"]
        or persisted["taskCount"] != 0
        or not persisted["missingTaskRejected"]
        or not persisted["submitRejected"]
    ):
        raise AssertionError(f"real binding checks failed: {persisted}")
    wait_for(
        automation,
        "return !!document.querySelector("
        f"'[data-testid=\"project-card-{persisted['project']}\"]'"
        ")",
        "created project card",
    )
    wait_for(
        automation,
        "return window.__kurobakoEvents.some((change) => "
        "change.resource === 'node' && change.kind === 'created' && "
        f"change.id === {json.dumps(persisted['node'])});",
        "node created resource change",
    )
    automation.eval(
        "window.__kurobakoUnsubscribe?.(); "
        "delete window.__kurobakoUnsubscribe; return true;"
    )
    automation.eval(
        "document.querySelector("
        f"'[data-testid=\"project-card-{persisted['project']}\"]'"
        ").click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]');",
        "workspace",
    )
    wait_for(
        automation,
        "return typeof window.kurobakoFlushPending === 'function'",
        "workspace flush hook",
    )
    wait_for_saved(automation)
    return persisted


def _verify_second_instance_activation(
    app: Path,
    temp: Path,
    env: dict,
    config: Path,
    data: Path,
    first: subprocess.Popen,
    automation: Automation,
):
    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(
        automation,
        "return false;",
        "first window hidden",
        condition=lambda: window_visible(automation) is False,
    )
    second_socket = temp / "activation-second.sock"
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
        raise AssertionError(f"second instance exited with status {second.returncode}")
    if first.poll() is not None:
        raise AssertionError("second instance replaced the running first instance")
    wait_for(
        automation,
        "return true;",
        "first window activated",
        condition=lambda: window_visible(automation) is True,
    )


def _verify_rejected_quit(
    automation: Automation,
    first: subprocess.Popen,
    first_log_path: Path,
    persisted: dict,
):
    rejection_marker = f"kurobako-flush-rejection-{os.getpid()}-{time.time_ns()}"
    automation.eval(
        f"""
        window.__kurobakoOriginalFlush = window.kurobakoFlushPending;
        window.kurobakoFlushPending = () =>
          Promise.reject(new Error({json.dumps(rejection_marker)}));
        return true;
        """
    )
    automation.menu("文件", "退出 Kurobako")
    wait_for_log(first_log_path, rejection_marker, first)
    if first.poll() is not None:
        raise AssertionError("rejected flush exited the first process")
    wait_for(
        automation,
        "return true;",
        "window restored after rejected flush",
        condition=lambda: window_visible(automation) is True,
    )
    after_rejection = automation.eval(
        """
        (async () => {
          const renamed = await window.mygo.call(
            'Projects.RenameProject',
            %s,
            '拒绝后仍可写入'
          );
          const project = await window.mygo.call(
            'Projects.GetProject', renamed.id
          );
          return {id: project.id, name: project.name};
        })()
        """
        % json.dumps(persisted["project"])
    )
    if after_rejection != {
        "id": persisted["project"],
        "name": "拒绝后仍可写入",
    }:
        raise AssertionError(f"IPC failed after rejected flush: {after_rejection}")
    automation.eval(
        "window.kurobakoFlushPending = window.__kurobakoOriginalFlush; "
        "return true;"
    )
    wait_for_saved(automation)


def _flush_pending_viewport_on_exit(
    automation: Automation,
    first_socket: Path,
    first: subprocess.Popen,
    config: Path,
    persisted: dict,
):
    baseline_viewport = read_viewport(automation)
    stored_baseline = read_database_viewport(
        database_path(config), persisted["project"]
    )
    assert_viewport(stored_baseline, baseline_viewport, "baseline viewport")
    automation.eval(
        """
        (() => {
          const hold = {
            captured: false, cleared: false, id: null, callback: null
          };
          const realSetTimeout = window.setTimeout.bind(window);
          const realClearTimeout = window.clearTimeout.bind(window);
          window.__viewportHold = hold;
          window.__realSetTimeout = realSetTimeout;
          window.__realClearTimeout = realClearTimeout;
          window.setTimeout = (fn, delay, ...args) => {
            if (!hold.captured && delay === 420 && typeof fn === 'function') {
              hold.captured = true;
              hold.callback = fn;
              hold.args = args;
              hold.id = realSetTimeout(() => {}, 0);
              return hold.id;
            }
            return realSetTimeout(fn, delay, ...args);
          };
          window.clearTimeout = (id) => {
            if (id === hold.id) {
              hold.cleared = true;
              return realClearTimeout(id);
            }
            return realClearTimeout(id);
          };
          return true;
        })()
        """
    )
    pan_canvas(automation, 72, 36)
    wait_for(
        automation,
        "return window.__viewportHold?.captured === true;",
        "pending viewport save",
    )
    wait_for(
        automation,
        "return true;",
        "moved viewport",
        condition=lambda: read_viewport(automation) != baseline_viewport,
    )
    target_viewport = read_viewport(automation)
    automation.eval(
        """
        window.__exitFlush = {entered: false, release: null};
        window.kurobakoFlushPending = async () => {
          window.__exitFlush.entered = true;
          await new Promise((resolve) => {
            window.__exitFlush.release = resolve;
          });
          return window.__kurobakoOriginalFlush();
        };
        return true;
        """
    )
    exit_deadline = time.monotonic() + 2.0
    release_confirmed = False
    transport_failure = None
    try:
        automation.menu("文件", "退出 Kurobako", deadline=exit_deadline)
        check_deadline(exit_deadline)
        while not automation.eval(
            "return window.__exitFlush?.entered === true;",
            deadline=exit_deadline,
        ):
            check_deadline(exit_deadline)
            remaining = exit_deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("single-instance E2E deadline exceeded")
            time.sleep(min(0.01, remaining))
        check_deadline(exit_deadline)
        if first.poll() is not None:
            raise AssertionError("application exited before the save barrier")
        if window_visible(automation, deadline=exit_deadline) is not True:
            raise AssertionError("quit flush gate hid the first window")
        check_deadline(exit_deadline)
        assert_viewport(
            read_database_viewport(
                database_path(config), persisted["project"], exit_deadline
            ),
            baseline_viewport,
            "viewport before save barrier release",
        )
        check_deadline(exit_deadline)
        automation.eval(
            "window.__exitFlush.release?.(); return true;",
            deadline=exit_deadline,
        )
        release_confirmed = True
        check_deadline(exit_deadline)
    except (TimeoutError, OSError) as cause:
        transport_failure = cause
    finally:
        if not release_confirmed:
            if first.poll() is not None:
                release_confirmed = True
            else:
                automation.close()
                recovery_deadline = time.monotonic() + 2.0
                try:
                    _recover_exit_state(
                        first_socket, automation.window, recovery_deadline
                    )
                except Exception as recovery:
                    if transport_failure is not None:
                        raise RuntimeError(
                            "exit gate recovery failed after transport error"
                        ) from recovery
                    raise
                else:
                    release_confirmed = True
    if transport_failure is not None and not release_confirmed:
        raise transport_failure
    wait_for_exit(first)
    assert_viewport(
        read_database_viewport(database_path(config), persisted["project"]),
        target_viewport,
        "viewport after quit",
    )
    return target_viewport


def _verify_restart(
    app: Path,
    temp: Path,
    env: dict,
    config: Path,
    data: Path,
    persisted: dict,
    target_viewport,
):
    restart_socket = temp / "activation-restart.sock"
    restarted, restart_automation, restart_log = start_app(
        app,
        app_env(env, config, data, restart_socket),
        restart_socket,
        temp / "activation-restart.log",
    )
    try:
        wait_for(
            restart_automation,
            "return !!document.querySelector("
            f"'[data-testid=\"project-card-{persisted['project']}\"]'"
            ")",
            "restored project card",
        )
        restart_automation.eval(
            "document.querySelector("
            f"'[data-testid=\"project-card-{persisted['project']}\"]'"
            ").click(); return true;"
        )
        wait_for(
            restart_automation,
            "return !!document.querySelector('[data-testid=workspace]');",
            "restored workspace",
        )
        assert_viewport(
            read_viewport(restart_automation),
            target_viewport,
            "restored viewport",
        )
        restored = restart_automation.eval(
            f"""
            (async () => {{
              const project = await window.mygo.call(
                'Projects.GetProject', {json.dumps(persisted["project"])}
              );
              const node = await window.mygo.call(
                'Nodes.GetNode', {json.dumps(persisted["node"])}
              );
              return {{
                project: {{id: project.id, viewport: project.viewport}},
                node: node.id
              }};
            }})()
            """
        )
        if (
            restored["project"]["id"] != persisted["project"]
            or restored["node"] != persisted["node"]
        ):
            raise AssertionError(f"restart lost persisted records: {restored}")
        viewport = restored["project"]["viewport"]
        restarted_viewport = (
            float(viewport["x"]),
            float(viewport["y"]),
            float(viewport["zoom"]),
        )
        assert_viewport(
            restarted_viewport,
            target_viewport,
            "restarted IPC project viewport",
        )
    finally:
        stop_app(restarted, restart_automation, restart_log)


def _terminate_first_process(
    first: subprocess.Popen, automation: Automation, first_log
):
    try:
        automation.close()
        if first.poll() is None:
            stop_process(first)
    finally:
        if not first_log.closed:
            first_log.close()


def verify_activation(app: Path, temp: Path, env: dict):
    config = temp / "activation-config"
    data = temp / "activation-data"
    first_socket = temp / "activation-first.sock"
    first_log_path = temp / "activation-first.log"
    first, automation, first_log = start_app(
        app, app_env(env, config, data, first_socket), first_socket, first_log_path
    )
    try:
        persisted = _create_persisted_workspace(automation, config)
        _verify_second_instance_activation(
            app, temp, env, config, data, first, automation
        )
        _verify_rejected_quit(automation, first, first_log_path, persisted)
        target_viewport = _flush_pending_viewport_on_exit(
            automation, first_socket, first, config, persisted
        )
    finally:
        _terminate_first_process(first, automation, first_log)
    _verify_restart(app, temp, env, config, data, persisted, target_viewport)


def verify_fail_closed(app: Path, temp: Path, env: dict):
    config = temp / "fail-closed-config"
    data = temp / "fail-closed-data"
    data_dir = config / "Kurobako"
    data_dir.mkdir(parents=True)
    lock_path = data_dir / "kurobako.lock"
    lock_path.write_bytes(b"locked")
    os.chmod(lock_path, 0o400)
    socket_path = temp / "fail-closed.sock"
    require_short_unix_socket(socket_path)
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
    parser.add_argument("--temp-root", default="/tmp")
    args = parser.parse_args()
    app = Path(args.app).resolve()
    if not app.is_file():
        parser.error(f"app does not exist: {app}")
    for command in ("mutter", "dbus-daemon"):
        if not shutil.which(command):
            raise RuntimeError(f"single-instance E2E requires {command}")

    temp_path = None
    try:
        with tempfile.TemporaryDirectory(
            dir=args.temp_root, prefix="kb-si-"
        ) as temp:
            temp_path = Path(temp)
            env = os.environ.copy()
            with isolated_session_bus(temp_path, env):
                with status_notifier_watcher(temp_path, env):
                    with isolated_display(temp_path, env, False):
                        verify_activation(app, temp_path, env)
                        verify_fail_closed(app, temp_path, env)
                        verify_isolated_data_directories(app, temp_path, env)
    except BaseException:
        if temp_path is not None and temp_path.exists():
            raise AssertionError("single-instance E2E temporary root was not removed")
        raise
    if temp_path is not None and temp_path.exists():
        raise AssertionError("single-instance E2E temporary root was not removed")
    print("single-instance E2E: ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
