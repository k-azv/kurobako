"""域 12 跨平台桌面 E2E：单生命周期 5 步最小跨进程/跨运行时接线闭环

覆盖离线入口分流、真实 WebView 活选区 Pull、无刷新零抢焦点协同与生成闭环、
关窗隐藏态在线不弹窗及正常退出唤醒在途等待返回退出码 3
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import time
from typing import Any

from e2e import providers as provider_lib
from e2e.dom import (
    add_node,
    assert_viewport,
    click,
    create_project,
    mygo_call,
    read_viewport,
    wait_for,
    wait_selector,
    wait_until,
)
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    CAP_POSIX_PERMS,
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    popen_session,
    start_app,
    stop_process,
    wait_for_exit,
    window_visible,
)
from e2e.media_fixtures import write_png


REQUIRED_CAPABILITIES: tuple[str, ...] = ()

_ENVELOPE_SCHEMA = "kurobako.cli/v1"
_SKILL_MAX_BYTES = 6000
_QUIT_MARKER = "退出等待"


def _resolve_cli_binary(app: Path) -> Path:
    if os.name == "nt":
        companion = app.parent / "bin" / "kurobako.exe"
        if not companion.is_file():
            raise AssertionError(f"missing Windows companion CLI binary: {companion}")
        return companion
    return app


def _make_cli_env(data_dir: Path) -> dict[str, str]:
    env = os.environ.copy()
    # CLI 子进程严禁继承桌面自动化通道与 GUI 显示/总线环境
    for key in (
        "MYGO_AUTOMATION",
        "MYGO_NATIVE_SQLITECORE",
        "KUROBAKO_E2E_CONTENT_SIZE",
        "KUROBAKO_LOOPBACK_ONLY",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "WAYLAND_SOCKET",
        "DBUS_SESSION_BUS_ADDRESS",
        "XDG_RUNTIME_DIR",
    ):
        env.pop(key, None)
    env["KUROBAKO_DATA_DIR"] = str(data_dir)
    return env


def _parse_single_json_line(raw: str, label: str) -> dict[str, Any]:
    lines = [line for line in raw.splitlines() if line.strip()]
    if len(lines) != 1:
        raise AssertionError(f"{label}: expected single-line JSON on stdout, got {len(lines)} lines: {raw!r}")
    payload = json.loads(lines[0])
    if not isinstance(payload, dict) or payload.get("schema") != _ENVELOPE_SCHEMA:
        raise AssertionError(f"{label}: unexpected envelope: {payload!r}")
    return payload


def _run_cli(
    cli_bin: Path,
    args: list[str],
    *,
    cli_env: dict[str, str],
    cwd: Path,
    timeout: float = 30.0,
) -> tuple[int, str]:
    proc = subprocess.run(
        [str(cli_bin), *args],
        cwd=cwd,
        env=cli_env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=timeout,
        check=False,
    )
    if proc.stderr != "":
        raise AssertionError(f"CLI {' '.join(args)} wrote unexpected stderr: {proc.stderr!r}")
    return proc.returncode, proc.stdout


def _run_cli_json(
    cli_bin: Path,
    args: list[str],
    *,
    cli_env: dict[str, str],
    cwd: Path,
    want_exit: int = 0,
    timeout: float = 30.0,
) -> dict[str, Any]:
    code, stdout = _run_cli(cli_bin, args, cli_env=cli_env, cwd=cwd, timeout=timeout)
    if code != want_exit:
        raise AssertionError(f"CLI {' '.join(args)} exited {code}, want {want_exit}; stdout={stdout!r}")
    return _parse_single_json_line(stdout, " ".join(args))


def _step1_offline_routing(cli_bin: Path, cli_env: dict[str, str], data_dir: Path, work_dir: Path) -> None:
    status_env = _run_cli_json(cli_bin, ["status"], cli_env=cli_env, cwd=work_dir, want_exit=3)
    if status_env.get("ok") is not False or (status_env.get("error") or {}).get("code") != "desktop_not_running":
        raise AssertionError(f"offline status envelope mismatch: {status_env!r}")

    code, skill_md = _run_cli(cli_bin, ["skill"], cli_env=cli_env, cwd=work_dir)
    skill_bytes = len(skill_md.encode("utf-8"))
    if code != 0 or skill_md.startswith("---") or "# Kurobako CLI" not in skill_md or skill_bytes > _SKILL_MAX_BYTES:
        raise AssertionError(f"offline skill output invalid (code={code}, bytes={skill_bytes}): {skill_md[:200]!r}")

    discover_env = _run_cli_json(cli_bin, ["discover"], cli_env=cli_env, cwd=work_dir, want_exit=0)
    data = discover_env.get("data") or {}
    cmd_paths = {item.get("path") for item in data.get("commands") or []}
    if discover_env.get("ok") is not True or not {"status", "node submit", "task wait"}.issubset(cmd_paths):
        raise AssertionError(f"offline discover index incomplete: {discover_env!r}")

    if (data_dir / "control.json").exists() or (data_dir / "kurobako.db").exists():
        raise AssertionError("offline CLI unexpectedly initialized desktop state")


def _step2_live_selection_pull(
    ctx: SuiteContext,
    automation: Automation,
    cli_bin: Path,
    cli_env: dict[str, str],
    data_dir: Path,
    work_dir: Path,
    project_id: str,
    seed_node_id: str,
) -> None:
    label_sel = f"[data-testid=node-name-label-floating-{seed_node_id}]"
    wait_selector(automation, label_sel, "seed node name label", visible=True)
    click(automation, label_sel)
    wait_for(
        automation,
        f"const ws = window.kurobakoGetActiveWorkspace?.(); return Boolean(ws && ws.project_id === {json.dumps(project_id)} && ws.selected_node_ids.length === 1 && ws.selected_node_ids[0] === {json.dumps(seed_node_id)});",
        "selected seed node visible in active workspace hook",
    )
    control_file = data_dir / "control.json"
    if ctx.has_capability(CAP_POSIX_PERMS):
        mode = stat.S_IMODE(os.stat(control_file).st_mode)
        if mode != 0o600:
            raise AssertionError(f"control.json mode = {oct(mode)}, want 0o600")
    else:
        ctx.record_skip("control_json_mode_0600", CAP_POSIX_PERMS, "POSIX permission bits are unavailable on Windows")

    expected_ws = automation.eval("return window.kurobakoGetActiveWorkspace();")
    status_env = _run_cli_json(cli_bin, ["status"], cli_env=cli_env, cwd=work_dir, want_exit=0)
    data = status_env.get("data") or {}
    ws = data.get("active_workspace")
    if (
        status_env.get("ok") is not True
        or data.get("online") is not True
        or Path(str(data.get("data_dir", ""))).resolve() != data_dir.resolve()
        or not isinstance(ws, dict)
        or ws.get("project_id") != project_id
        or ws.get("selected_node_ids") != [seed_node_id]
        or ws.get("selected_group_id") is not None
        or abs(float(ws.get("zoom", 0.0)) - float(expected_ws["zoom"])) > 0.01
    ):
        raise AssertionError(f"live status active_workspace mismatch: got={status_env!r}, expected_ws={expected_ws!r}")
    got_center = ws.get("viewport_center") or {}
    want_center = expected_ws.get("viewport_center") or {}
    if abs(float(got_center.get("x", 0.0)) - float(want_center["x"])) > 2.0 or abs(
        float(got_center.get("y", 0.0)) - float(want_center["y"])
    ) > 2.0:
        raise AssertionError(f"active_workspace viewport_center mismatch: got={got_center!r}, want={want_center!r}")


def _step3_no_reload_coedit_and_generate(
    automation: Automation,
    cli_bin: Path,
    cli_env: dict[str, str],
    data_dir: Path,
    artifacts: Path,
    fake: FakeProviderServer,
    project_id: str,
    seed_node_id: str,
    provider_id: str,
) -> str:
    page_token = f"alive-{os.getpid()}-{time.time_ns()}"
    automation.eval(f"window.__agentCliPageToken = {json.dumps(page_token)}; return true;")
    viewport_before = read_viewport(automation)
    write_png(artifacts / "cli-ref.png", 320, 180, (80, 140, 180))

    created = _run_cli_json(
        cli_bin,
        ["node", "create", "--project", project_id, "--type", "image", "--near", seed_node_id],
        cli_env=cli_env,
        cwd=artifacts,
    )
    node_id = str((created.get("data") or {}).get("id", ""))
    if not node_id:
        raise AssertionError(f"node create returned empty id: {created!r}")

    updated = _run_cli_json(
        cli_bin,
        [
            "node",
            "update",
            node_id,
            "--name",
            "CLI 协同图",
            "--provider",
            provider_id,
            "--model",
            "MiniMax-H3-Image",
            "--mode",
            "reference",
            "--prompt",
            "H3 CLI 协同生图",
        ],
        cli_env=cli_env,
        cwd=artifacts,
    )
    if (updated.get("data") or {}).get("name") != "CLI 协同图":
        raise AssertionError(f"node update did not apply name: {updated!r}")

    # 传相对文件名以同时验证 CLI 按终端工作目录解析本地路径
    ref_added = _run_cli_json(
        cli_bin,
        ["node", "ref", "add", "--node", node_id, "--file", "cli-ref.png", "--role", "reference"],
        cli_env=cli_env,
        cwd=artifacts,
    )
    if not (ref_added.get("data") or {}).get("slot_id"):
        raise AssertionError(f"node ref add returned no slot_id: {ref_added!r}")

    submitted = _run_cli_json(
        cli_bin,
        ["node", "submit", node_id, "--wait", "--timeout", "60s"],
        cli_env=cli_env,
        cwd=artifacts,
        timeout=75.0,
    )
    submit_data = submitted.get("data") or {}
    tasks = submit_data.get("tasks") or []
    if submitted.get("ok") is not True or submit_data.get("completed") is not True or len(tasks) != 1:
        raise AssertionError(f"node submit --wait did not succeed cleanly: {submitted!r}")
    task = tasks[0]
    raw_output_path = str(task.get("output_file_path", ""))
    output_path = Path(raw_output_path)
    if (
        task.get("status") != "succeeded"
        or task.get("read_only") is not True
        or not output_path.is_absolute()
        or not output_path.is_file()
        or output_path.stat().st_size <= 0
        or not output_path.resolve().is_relative_to(data_dir.resolve())
    ):
        raise AssertionError(f"invalid task output_file_path payload: {task!r}")
    if not fake.get_requests(method="POST", exact_path="/v1/images/edits"):
        raise AssertionError("reference image generation did not reach /v1/images/edits")

    wait_for(
        automation,
        f"""
        const card = document.querySelector('.react-flow__node[data-id={json.dumps(node_id)}]');
        if (!card) return false;
        const img = card.querySelector('img');
        return (card.textContent || '').includes('CLI 协同图') && Boolean(img) && img.complete && img.naturalWidth > 0;
        """,
        "canvas live updated with CLI generated image",
        timeout=20.0,
    )
    if automation.eval("return window.__agentCliPageToken;") != page_token:
        raise AssertionError("WebView reloaded during CLI co-editing")
    live_ws = automation.eval("return window.kurobakoGetActiveWorkspace?.();")
    if not live_ws or live_ws.get("selected_node_ids") != [seed_node_id]:
        raise AssertionError(f"CLI co-editing altered selection: {live_ws!r}")
    assert_viewport(read_viewport(automation), viewport_before, "viewport preserved after CLI co-editing")
    return node_id


def _step4_hidden_tray_online(
    automation: Automation,
    cli_bin: Path,
    cli_env: dict[str, str],
    work_dir: Path,
    project_id: str,
    image_node_id: str,
) -> None:
    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(automation, "return false;", "window hidden to tray", condition=lambda: window_visible(automation) is False)

    status_env = _run_cli_json(cli_bin, ["status"], cli_env=cli_env, cwd=work_dir, want_exit=0)
    if status_env.get("ok") is not True or (status_env.get("data") or {}).get("online") is not True:
        raise AssertionError(f"status failed while window hidden: {status_env!r}")
    canvas_env = _run_cli_json(cli_bin, ["canvas", "get", project_id], cli_env=cli_env, cwd=work_dir, want_exit=0)
    node_ids = {n.get("id") for n in ((canvas_env.get("data") or {}).get("nodes") or [])}
    if image_node_id not in node_ids:
        raise AssertionError(f"canvas get missing {image_node_id} while hidden: {canvas_env!r}")
    updated = _run_cli_json(
        cli_bin,
        ["node", "update", image_node_id, "--name", "隐藏态更新"],
        cli_env=cli_env,
        cwd=work_dir,
        want_exit=0,
    )
    if (updated.get("data") or {}).get("name") != "隐藏态更新":
        raise AssertionError(f"node update failed while hidden: {updated!r}")

    if window_visible(automation) is not False:
        raise AssertionError("CLI read/write unexpectedly popped hidden window")
    node_record = mygo_call(automation, "Nodes.GetNode", image_node_id)
    if node_record.get("name") != "隐藏态更新":
        raise AssertionError(f"automation read did not observe hidden CLI write: {node_record!r}")


def _step5_quit_wakes_wait(
    session: Any,
    cli_bin: Path,
    cli_env: dict[str, str],
    data_dir: Path,
    work_dir: Path,
    fake: FakeProviderServer,
    project_id: str,
    near_node_id: str,
    provider_id: str,
) -> None:
    session.automation.eval("window.__kurobakoE2EConfirmQuit = () => true; return true;")

    created = _run_cli_json(
        cli_bin,
        ["node", "create", "--project", project_id, "--type", "video", "--near", near_node_id],
        cli_env=cli_env,
        cwd=work_dir,
    )
    video_id = str((created.get("data") or {}).get("id", ""))
    _run_cli_json(
        cli_bin,
        [
            "node",
            "update",
            video_id,
            "--provider",
            provider_id,
            "--model",
            "MiniMax-H3-Max",
            "--mode",
            "text-to-video",
            "--param",
            "resolution=480P",
            "--param",
            "duration=5",
            "--prompt",
            _QUIT_MARKER,
        ],
        cli_env=cli_env,
        cwd=work_dir,
    )
    submitted = _run_cli_json(cli_bin, ["node", "submit", video_id], cli_env=cli_env, cwd=work_dir)
    tasks = (submitted.get("data") or {}).get("tasks") or []
    if len(tasks) != 1 or not tasks[0].get("id"):
        raise AssertionError(f"unexpected video submit payload: {submitted!r}")
    wait_task_id = str(tasks[0]["id"])

    wait_until(
        lambda: (
            fake.v2_create_count(_QUIT_MARKER) == 1
            and bool(fake.latest_v2_for(_QUIT_MARKER).get("id"))
            and (
                (
                    _run_cli_json(cli_bin, ["task", "get", wait_task_id], cli_env=cli_env, cwd=work_dir).get("data")
                    or {}
                ).get("status")
                in ("queued", "running")
            )
        ),
        "cloud video task queued with remote task ID",
        timeout=20.0,
    )

    wait_proc = popen_session(
        [str(cli_bin), "task", "wait", wait_task_id, "--timeout", "60s"],
        cwd=work_dir,
        env=cli_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        time.sleep(0.5)  # allow-sleep: negative assertion verifying task wait stays blocked before quit
        if wait_proc.poll() is not None:
            out, err = wait_proc.communicate(timeout=2.0)
            raise AssertionError(f"task wait exited before desktop quit (rc={wait_proc.returncode}, out={out!r}, err={err!r})")
        session.automation.menu("文件", "退出 Kurobako")
        stdout, stderr = wait_proc.communicate(timeout=15.0)
    finally:
        stop_process(wait_proc)

    if stderr != "":
        raise AssertionError(f"task wait wrote unexpected stderr on quit: {stderr!r}")
    if wait_proc.returncode != 3:
        raise AssertionError(f"task wait exited {wait_proc.returncode}, want 3; stdout={stdout!r}")
    payload = _parse_single_json_line(stdout, "task wait shutdown")
    err_code = (payload.get("error") or {}).get("code")
    snap_tasks = (payload.get("data") or {}).get("tasks") or []
    if payload.get("ok") is not False or err_code != "desktop_shutting_down" or not any(
        t.get("id") == wait_task_id for t in snap_tasks
    ):
        raise AssertionError(f"unexpected shutdown wait envelope: {payload!r}")

    wait_for_exit(session.process, timeout=15.0)
    if (data_dir / "control.json").exists():
        raise AssertionError("control.json remained after graceful desktop quit")


def run(ctx: SuiteContext) -> None:
    cli_bin = _resolve_cli_binary(ctx.app)
    with ctx.make_temp_dir("kb-cli-") as temp:
        temp_path = Path(temp)
        artifacts = temp_path / "artifacts"
        artifacts.mkdir(exist_ok=True)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(), temp_path / "config", temp_path / "data", socket_path, extra=ctx.extra_env
        )
        data_dir = Path(env["KUROBAKO_DATA_DIR"])
        cli_env = _make_cli_env(data_dir)

        _step1_offline_routing(cli_bin, cli_env, data_dir, artifacts)

        with FakeProviderServer(temp_path / "fake-media", queued_markers=(_QUIT_MARKER,)) as fake, isolated_desktop(
            temp_path, env
        ):
            session = start_app(
                ctx.app, env, socket_path, temp_path / "desktop.log", wait_selector="[data-testid=project-list]"
            )
            try:
                provider = provider_lib.create_minimax_provider(
                    session.automation,
                    "MiniMax Agent CLI",
                    base_url=fake.base_url,
                    api_key="agent-cli-key",
                    models=("MiniMax-H3-Image", "MiniMax-H3-Max"),
                )
                project_id = create_project(session.automation, "Agent CLI 闭环")
                seed_node_id = add_node(session.automation, "text")

                _step2_live_selection_pull(
                    ctx, session.automation, cli_bin, cli_env, data_dir, artifacts, project_id, seed_node_id
                )
                image_node_id = _step3_no_reload_coedit_and_generate(
                    session.automation,
                    cli_bin,
                    cli_env,
                    data_dir,
                    artifacts,
                    fake,
                    project_id,
                    seed_node_id,
                    str(provider["id"]),
                )
                _step4_hidden_tray_online(
                    session.automation, cli_bin, cli_env, artifacts, project_id, image_node_id
                )
                _step5_quit_wakes_wait(
                    session,
                    cli_bin,
                    cli_env,
                    data_dir,
                    artifacts,
                    fake,
                    project_id,
                    image_node_id,
                    str(provider["id"]),
                )
            finally:
                session.close(graceful=False)
