#!/usr/bin/env python3
"""在临时项目副本中验证 mygo dev 冷启动及进程清理"""

import os
from pathlib import Path
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request

import e2e.harness as harness


def session_processes(marker):
    processes = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            environment = (entry / 'environ').read_bytes().split(b'\0')
            if f'KUROBAKO_DEV_SMOKE={marker}'.encode() in environment:
                processes.append(int(entry.name))
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return processes


def wait_for_cleanup(marker):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if not session_processes(marker):
            return
        time.sleep(0.1)
    raise AssertionError(f'dev session left processes: {session_processes(marker)}')


def main():
    root = Path(__file__).resolve().parent.parent
    with harness.short_temp_dir(prefix='kb-dev-smoke-') as temporary:
        temp_path = Path(temporary)
        project = temp_path / 'project'
        shutil.copytree(
            root, project,
            ignore=shutil.ignore_patterns('.git', 'node_modules', '.mygo', 'dist', 'build', '__pycache__'),
        )
        (project / 'node_modules').symlink_to(root / 'node_modules', target_is_directory=True)
        bindings = project / 'src/mygo.ts'
        bindings.unlink()
        with socket.socket() as reservation:
            reservation.bind(('127.0.0.1', 0))
            port = reservation.getsockname()[1]
        if port == 5173:
            raise AssertionError('selected the host development port')
        url = f'http://127.0.0.1:{port}'
        config = project / 'mygo.config.ts'
        config.write_text(config.read_text().replace('http://localhost:5173', url).replace(
            'bun run dev:web', f'bun run dev:web --host 127.0.0.1 --port {port}',
        ))
        socket_path = str(harness.require_short_unix_socket(temp_path / 'automation.sock'))
        config_home = temp_path / 'config'
        data_home = temp_path / 'data'
        config_home.mkdir()
        data_home.mkdir()
        marker = temp_path.name
        env = os.environ.copy()
        env.update({
            'CGO_ENABLED': '0',
            'XDG_CONFIG_HOME': str(config_home),
            'XDG_DATA_HOME': str(data_home),
            'KUROBAKO_LOOPBACK_ONLY': '1',
            'MYGO_AUTOMATION': socket_path,
            'KUROBAKO_DEV_SMOKE': marker,
        })
        log_path = temp_path / 'dev.log'
        try:
            with harness.isolated_session_bus(temp_path, env):
                with harness.status_notifier_watcher(temp_path, env):
                    with harness.isolated_display(temp_path, env):
                        with log_path.open('w') as log:
                            process = subprocess.Popen(
                                harness.with_pdeathsig([str(project / 'node_modules/.bin/mygo'), 'dev']),
                                cwd=project, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
                            )
                            automation = None
                            try:
                                # 生成阶段也可能暴露 automation socket，先等待绑定与 Vite 就绪
                                deadline = time.monotonic() + 180
                                while not bindings.is_file() and time.monotonic() < deadline:
                                    if process.poll() is not None:
                                        raise AssertionError('mygo dev exited during generation')
                                    time.sleep(0.1)
                                assert bindings.is_file(), 'MYGO_GENERATE did not write bindings'
                                assert 'Projects' in bindings.read_text(), 'generated bindings missing services'
                                deadline = time.monotonic() + 30
                                while True:
                                    try:
                                        with urllib.request.urlopen(url, timeout=5) as response:
                                            assert response.status == 200
                                            assert b'/@vite/client' in response.read(), 'Vite client missing'
                                        break
                                    except urllib.error.URLError:
                                        if process.poll() is not None or time.monotonic() > deadline:
                                            raise
                                        time.sleep(0.1)
                                harness.wait_for_socket(socket_path, process, 180)
                                window = harness.first_window_id(socket_path)
                                automation = harness.Automation(socket_path, window)
                                harness.wait_for(
                                    automation,
                                    'return !!document.querySelector("[data-testid=new-project-button]")',
                                    'development application frontend',
                                )
                                assert automation.eval('return location.origin') == url
                                automation.menu('文件', '退出 Kurobako')
                                harness.wait_for_exit(process)
                            finally:
                                if automation is not None:
                                    automation.close()
                                harness.stop_process(process)
            wait_for_cleanup(marker)
            with socket.socket() as probe:
                assert probe.connect_ex(('127.0.0.1', port)) != 0, 'Vite port still listening'
        except Exception:
            if log_path.exists():
                print(log_path.read_text(errors='replace'))
            raise
        finally:
            # 失败路径也只清理带本次会话标记的进程
            for process_id in session_processes(marker):
                try:
                    os.kill(process_id, 15)
                except ProcessLookupError:
                    pass
            deadline = time.monotonic() + 3
            while session_processes(marker) and time.monotonic() < deadline:
                time.sleep(0.1)
            for process_id in session_processes(marker):
                try:
                    os.kill(process_id, 9)
                except ProcessLookupError:
                    pass
    print(f'mygo dev smoke passed: MYGO_GENERATE, Vite ({port}), desktop, process cleanup')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
