"""领域套件 1：单实例锁、退出落盘屏障、托盘隐藏恢复、跨项目复制隔离与视口持久化"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import time
from typing import Any

from e2e.db import database_path, read_project_viewport
from e2e.dom import (
    add_node,
    assert_viewport,
    back_to_projects,
    click,
    close_text_editor,
    create_project,
    flush_pending,
    mygo_call,
    open_project,
    open_text_editor,
    pan_canvas,
    read_viewport,
    replace_editor_text,
    wait_for_saved,
    wait_selector,
)
from e2e.harness import (
    CAP_LINUX_TRAY,
    AppSession,
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    popen_session,
    require_short_unix_socket,
    restore_from_tray,
    run_two_phase_suite,
    start_app,
    stop_process,
    wait_for,
    wait_for_exit,
    window_visible,
)
from e2e.i18n_checks import wait_card_id_by_title


REQUIRED_CAPABILITIES: tuple[str, ...] = ()


def _check_deadline(deadline: float | None) -> None:
    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError("single-instance E2E deadline exceeded")


def _restore_page_wrappers(automation: Automation, deadline: float | None = None) -> None:
    automation.eval(
        "try{window.__exitFlush?.release?.();"
        "if(window.__kurobakoOriginalFlush)window.kurobakoFlushPending=window.__kurobakoOriginalFlush;"
        "if(window.__realSetTimeout){window.setTimeout=window.__realSetTimeout;window.clearTimeout=window.__realClearTimeout;}"
        "window.__kurobakoUnsubscribe?.();}catch(_){}return true;",
        deadline=deadline,
    )


def _recover_exit_state(socket_path: Path, window: int, deadline: float) -> None:
    with Automation(socket_path, window, deadline=deadline) as automation:
        errors: list[tuple[str, Exception]] = []
        for label, fn in (
            ("release exit gate", lambda: automation.eval("window.__exitFlush.release?.(); return true;", deadline=deadline)),
            ("restore page wrappers", lambda: _restore_page_wrappers(automation, deadline)),
        ):
            try:
                fn()
            except Exception as cause:
                errors.append((label, cause))
        if errors:
            detail = "; ".join(f"{label}: {err}" for label, err in errors)
            raise RuntimeError(f"exit gate recovery failed: {detail}") from errors[0][1]


def _wait_for_rejected_flush_log(path: Path, marker: str, process: subprocess.Popen[Any]) -> None:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if path.is_file():
            for line in path.read_text(errors="replace").splitlines():
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(event, dict) and event.get("message") == "flush pending before quit" and marker in str(event.get("error", "")):
                    return
        if process.poll() is not None:
            raise AssertionError(f"application exited before logging rejected flush {marker}")
        time.sleep(0.05)  # allow-sleep: polling app log for rejected flush marker
    raise AssertionError(f"timed out waiting for rejected flush {marker}")


def _si_create_workspace(automation: Automation, config: Path) -> dict[str, Any]:
    if not database_path(config).is_file():
        raise AssertionError("first instance did not create its database")
    automation.eval(
        "window.__kurobakoEvents=[];"
        "window.__kurobakoUnsubscribe=window.mygo.on('resourceChanged',c=>window.__kurobakoEvents.push(c));"
        "return true;"
    )
    persisted = automation.eval(
        """
        const project = await window.mygo.call('Projects.CreateProject', '单实例持久化');
        const canvasNode = await window.mygo.call('Projects.CreateCanvasNode', project.id, 'text', 24, 32);
        const node = await window.mygo.call('Nodes.GetNode', canvasNode.node.id);
        const canvas = await window.mygo.call('Projects.GetCanvas', project.id);
        const projectRead = await window.mygo.call('Projects.GetProject', project.id);
        const tasks = (await window.mygo.call('Generation.GetProjectTasksSnapshot', project.id, 50)).list_tasks;
        const checkErr = async (method, args, substr) => {
          try { await window.mygo.call(method, ...args); return false; }
          catch (err) {
            if (!(err instanceof Error && err.name === 'CallError')) throw new Error(method + ' did not reject with CallError');
            if (err.method !== method) throw new Error(method + ' CallError method = ' + err.method);
            if (typeof err.message !== 'string' || !err.message.trim()) throw new Error(method + ' CallError message is empty');
            if (substr && !err.message.includes(substr)) throw new Error(method + ' CallError message = ' + err.message);
            return true;
          }
        };
        const missingNodeRejected = await checkErr('Nodes.GetNode', ['missing-node'], '"code":"node_not_found"');
        const submitRejected = await checkErr('Nodes.SubmitNodeTask', [canvasNode.node.id], '');
        return {project:project.id,node:node.id,canvasNode:canvas.nodes[0].node.id,projectRead:projectRead.id,taskCount:tasks.length,missingNodeRejected,submitRejected};
        """
    )
    if (
        persisted["node"] != persisted["canvasNode"]
        or persisted["projectRead"] != persisted["project"]
        or persisted["taskCount"] != 0
        or not persisted["missingNodeRejected"]
        or not persisted["submitRejected"]
    ):
        raise AssertionError(f"real binding checks failed: {persisted}")
    wait_selector(automation, f'[data-testid="project-card-{persisted["project"]}"]', "created project card")
    wait_for(
        automation,
        "return window.__kurobakoEvents.some(c=>c.resource==='node'&&c.kind==='created'&&"
        f"c.id==={json.dumps(persisted['node'])});",
        "node created resource change",
    )
    automation.eval("window.__kurobakoUnsubscribe?.();delete window.__kurobakoUnsubscribe;return true;")
    open_project(automation, persisted["project"])
    wait_for(automation, "return typeof window.kurobakoFlushPending==='function';", "workspace flush hook")
    wait_for_saved(automation)
    return persisted


def _si_verify_second_activation(
    app: Path, temp: Path, env: dict[str, str], config: Path, data: Path, session: AppSession
) -> None:
    automation = session.automation
    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(automation, "return false;", "first window hidden", condition=lambda: window_visible(automation) is False)
    second_env = make_app_env(env, config, data, temp / "activation-second.sock")
    with (temp / "activation-second.log").open("w") as second_log:
        second = popen_session(
            [str(app)], cwd=app.parent, env=second_env, stdout=second_log, stderr=subprocess.STDOUT
        )
        try:
            wait_for_exit(second)
        finally:
            stop_process(second)
    if session.process.poll() is not None:
        raise AssertionError("second instance replaced the running first instance")
    wait_for(automation, "return true;", "first window activated", condition=lambda: window_visible(automation) is True)


def _si_verify_rejected_quit(session: AppSession, persisted: dict[str, Any]) -> None:
    automation = session.automation
    marker = f"kurobako-flush-rejection-{os.getpid()}-{time.time_ns()}"
    automation.eval(
        f"window.__kurobakoOriginalFlush=window.kurobakoFlushPending;"
        f"window.kurobakoFlushPending=()=>Promise.reject(new Error({json.dumps(marker)}));return true;"
    )
    automation.menu("文件", "退出 Kurobako")
    _wait_for_rejected_flush_log(session.log_path, marker, session.process)
    if session.process.poll() is not None:
        raise AssertionError("rejected flush exited the first process")
    wait_for(automation, "return true;", "window restored after rejected flush", condition=lambda: window_visible(automation) is True)
    after = automation.eval(
        f"const renamed=await window.mygo.call('Projects.RenameProject',{json.dumps(persisted['project'])},'拒绝后仍可写入');"
        "const project=await window.mygo.call('Projects.GetProject',renamed.id);"
        "return {id:project.id,name:project.name};"
    )
    if after != {"id": persisted["project"], "name": "拒绝后仍可写入"}:
        raise AssertionError(f"IPC failed after rejected flush: {after}")
    automation.eval("window.kurobakoFlushPending=window.__kurobakoOriginalFlush;return true;")
    wait_for_saved(automation)


def _si_flush_viewport_on_exit(session: AppSession, config: Path, persisted: dict[str, Any]) -> tuple[float, float, float]:
    automation, db_path = session.automation, database_path(config)
    baseline = read_viewport(automation)
    assert_viewport(read_project_viewport(db_path, persisted["project"]), baseline, "baseline viewport")
    automation.eval(
        "const hold={captured:false,cleared:false,id:null,callback:null};"
        "const rSet=window.setTimeout.bind(window),rClr=window.clearTimeout.bind(window);"
        "window.__viewportHold=hold;window.__realSetTimeout=rSet;window.__realClearTimeout=rClr;"
        "window.setTimeout=(fn,delay,...args)=>{if(!hold.captured&&delay===420&&typeof fn==='function'){"
        "hold.captured=true;hold.callback=fn;hold.args=args;hold.id=rSet(()=>{},0);return hold.id;}return rSet(fn,delay,...args);};"
        "window.clearTimeout=id=>{if(id===hold.id)hold.cleared=true;return rClr(id);};return true;"
    )
    pan_canvas(automation, 72, 36)
    wait_for(automation, "return window.__viewportHold?.captured===true;", "pending viewport save")
    wait_for(automation, "return true;", "moved viewport", condition=lambda: read_viewport(automation) != baseline)
    target_viewport = read_viewport(automation)
    automation.eval(
        "window.__exitFlush={entered:false,release:null};"
        "window.kurobakoFlushPending=async()=>{window.__exitFlush.entered=true;"
        "await new Promise(r=>{window.__exitFlush.release=r;});return window.__kurobakoOriginalFlush();};return true;"
    )
    exit_deadline, release_confirmed, transport_failure = time.monotonic() + 2.0, False, None
    try:
        automation.menu("文件", "退出 Kurobako", deadline=exit_deadline)
        _check_deadline(exit_deadline)
        while not automation.eval("return window.__exitFlush?.entered===true;", deadline=exit_deadline):
            _check_deadline(exit_deadline)
            remaining = exit_deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("single-instance E2E deadline exceeded")
            time.sleep(min(0.01, remaining))  # allow-sleep: polling exit flush barrier entry before deadline
        _check_deadline(exit_deadline)
        if session.process.poll() is not None:
            raise AssertionError("application exited before the save barrier")
        if window_visible(automation, deadline=exit_deadline) is not True:
            raise AssertionError("quit flush gate hid the first window")
        _check_deadline(exit_deadline)
        assert_viewport(
            read_project_viewport(db_path, persisted["project"], deadline=exit_deadline),
            baseline,
            "viewport before save barrier release",
        )
        _check_deadline(exit_deadline)
        automation.eval("window.__exitFlush.release?.(); return true;", deadline=exit_deadline)
        release_confirmed = True
        _check_deadline(exit_deadline)
    except (TimeoutError, OSError) as cause:
        transport_failure = cause
    finally:
        if not release_confirmed:
            if session.process.poll() is not None:
                release_confirmed = True
            else:
                automation.close()
                try:
                    _recover_exit_state(session.socket_path, session.window, time.monotonic() + 2.0)
                except Exception as recovery:
                    if transport_failure is not None:
                        raise RuntimeError("exit gate recovery failed after transport error") from recovery
                    raise
                release_confirmed = True
    if transport_failure is not None and not release_confirmed:
        raise transport_failure
    wait_for_exit(session.process)
    assert_viewport(read_project_viewport(db_path, persisted["project"]), target_viewport, "viewport after quit")
    return target_viewport


def _si_verify_restart(
    app: Path, temp: Path, env: dict[str, str], config: Path, data: Path, persisted: dict[str, Any], target_viewport: tuple[float, float, float]
) -> None:
    sock = temp / "activation-restart.sock"
    session = start_app(app, make_app_env(env, config, data, sock), sock, temp / "activation-restart.log", wait_selector="[data-testid=project-list]")
    try:
        open_project(session.automation, persisted["project"])
        assert_viewport(read_viewport(session.automation), target_viewport, "restored viewport")
        restored = session.automation.eval(
            f"const p=await window.mygo.call('Projects.GetProject',{json.dumps(persisted['project'])});"
            f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(persisted['node'])});"
            "return {project:{id:p.id,viewport:p.viewport},node:n.id};"
        )
        if restored["project"]["id"] != persisted["project"] or restored["node"] != persisted["node"]:
            raise AssertionError(f"restart lost persisted records: {restored}")
        vp = restored["project"]["viewport"]
        assert_viewport((float(vp["x"]), float(vp["y"]), float(vp["zoom"])), target_viewport, "restarted IPC project viewport")
    finally:
        session.close(graceful=True)


def _verify_activation(app: Path, temp: Path, env: dict[str, str]) -> None:
    config, data = temp / "activation-config", temp / "activation-data"
    sock = temp / "activation-first.sock"
    session = start_app(app, make_app_env(env, config, data, sock), sock, temp / "activation-first.log", wait_selector="[data-testid=project-list]")
    try:
        persisted = _si_create_workspace(session.automation, config)
        _si_verify_second_activation(app, temp, env, config, data, session)
        _si_verify_rejected_quit(session, persisted)
        target_viewport = _si_flush_viewport_on_exit(session, config, persisted)
    finally:
        session.close(graceful=False)
    _si_verify_restart(app, temp, env, config, data, persisted, target_viewport)


def _verify_fail_closed(app: Path, temp: Path, env: dict[str, str]) -> None:
    config, data = temp / "fail-closed-config", temp / "fail-closed-data"
    lock_dir = config / "Kurobako"
    lock_dir.mkdir(parents=True)
    lock_path = lock_dir / "kurobako.lock"
    lock_path.write_bytes(b"locked")
    os.chmod(lock_path, 0o400)
    sock = require_short_unix_socket(temp / "fail-closed.sock")
    fail_env = make_app_env(env, config, data, sock)
    with (temp / "fail-closed.log").open("w") as log:
        process = popen_session(
            [str(app)], cwd=app.parent, env=fail_env, stdout=log, stderr=subprocess.STDOUT
        )
        try:
            deadline = time.monotonic() + 20.0
            while process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)  # allow-sleep: polling fail-closed process exit
            if process.poll() is None:
                raise AssertionError("fail-closed startup did not exit")
            if process.returncode == 0:
                raise AssertionError("fail-closed startup exited successfully")
        finally:
            stop_process(process)
    if database_path(config).exists():
        raise AssertionError("fail-closed startup created a database")


def _verify_isolated_data_directories(app: Path, temp: Path, env: dict[str, str]) -> None:
    c1, d1, s1 = temp / "isolated-first-config", temp / "isolated-first-data", temp / "isolated-first.sock"
    c2, d2, s2 = temp / "isolated-second-config", temp / "isolated-second-data", temp / "isolated-second.sock"
    first = start_app(app, make_app_env(env, c1, d1, s1), s1, temp / "isolated-first.log", wait_selector="[data-testid=project-list]")
    try:
        second = start_app(app, make_app_env(env, c2, d2, s2), s2, temp / "isolated-second.log", wait_selector="[data-testid=project-list]")
        try:
            if first.process.poll() is not None or second.process.poll() is not None:
                raise AssertionError("one isolated instance exited early")
            if not database_path(c1).is_file() or not database_path(c2).is_file():
                raise AssertionError("isolated instance missing database")
            if database_path(c1) == database_path(c2):
                raise AssertionError("isolated instances share a database")
        finally:
            second.close(graceful=True)
    finally:
        first.close(graceful=True)


def run_single_instance(ctx: SuiteContext) -> None:
    """验证单数据目录单实例锁、二次启动激活、退出保存失败恢复与落盘屏障"""
    temp_path: Path | None = None
    with ctx.make_temp_dir("kb-si-") as temp:
        temp_path = Path(temp)
        env = os.environ.copy()
        with isolated_desktop(temp_path, env):
            _verify_activation(ctx.app, temp_path, env)
            _verify_fail_closed(ctx.app, temp_path, env)
            _verify_isolated_data_directories(ctx.app, temp_path, env)
    if temp_path is not None and temp_path.exists():
        raise AssertionError("single-instance E2E temporary root was not removed")
    print("single-instance E2E: ok")


# --- 领域套件 1：托盘隐藏恢复、跨项目复制数据隔离与视口跨重启持久化 ---

def _edit_canvas_text(automation: Automation, node_id: str, text: str) -> None:
    open_text_editor(automation, node_id)
    replace_editor_text(automation, text)
    flush_pending(automation)
    close_text_editor(automation)
    wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).text_body==={json.dumps(text)};",
        f"text body saved {node_id}",
    )


def _run_first(
    automation: Automation, _window: int, pid: int, _temp_path: Path, _env: dict[str, str], ctx: SuiteContext
) -> tuple[str, str, str, tuple[float, float, float]]:
    stamp = time.strftime("%H%M%S")
    project_name = f"Alpha 项目 {stamp}"
    project_id = create_project(automation, project_name)
    assert_viewport(read_viewport(automation), (0.0, 0.0, 1.0), "initial viewport")
    source_text_node = add_node(automation, "text")
    _edit_canvas_text(automation, source_text_node, "主片分镜初稿")

    # 1 次平移 + 缩放跨重启视口持久化
    before_pan = read_viewport(automation)
    pan_canvas(automation, 160, 90)
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        f"return Math.abs(Number(w.dataset.viewportX)-({before_pan[0]}))>100"
        f"&&Math.abs(Number(w.dataset.viewportY)-({before_pan[1]}))>50;",
        "canvas pan",
    )
    click(automation, '[data-testid="zoom-in"]')
    wait_for(automation, "return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)>1.1;", "canvas zoom")
    wait_for_saved(automation)
    target_viewport = read_viewport(automation)
    assert target_viewport != before_pan

    # 真实 Linux 托盘隐藏与恢复（非 Linux 显式记录 skip）
    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(automation, "return false;", "window hide", condition=lambda: window_visible(automation) is False)
    assert automation.call("windows")["windows"], "window disappeared instead of hiding"
    if ctx.has_capability(CAP_LINUX_TRAY):
        restore_from_tray(pid, bus_address=_env.get("DBUS_SESSION_BUS_ADDRESS"))
    else:
        ctx.record_skip("tray_menu_restore", CAP_LINUX_TRAY, "tray menu click requires Linux StatusNotifierWatcher")
        automation.menu("文件", "显示窗口")
    wait_for(automation, "return true;", "window restore", condition=lambda: window_visible(automation) is True)

    # 跨项目数据隔离闭环：复制项目 → 打开副本并编辑正文 → 原项目不受影响 → 删除副本 → 原项目完好
    back_to_projects(automation)
    ctx.capture_scene(automation, "kurobako-scene-01-projects.png")
    click(automation, f"[data-testid=project-card-more-{project_id}]")
    wait_selector(automation, "[data-testid=project-card-menu]", "project card menu", visible=True)
    click(automation, "[data-testid=project-context-duplicate]")
    clone_name = f"{project_name} 副本"
    clone_id = wait_card_id_by_title(automation, clone_name, "duplicate clone card")
    wait_selector(automation, "[data-testid=project-duplicate-toast-open]", "duplicate toast open", visible=True)
    click(automation, "[data-testid=project-duplicate-toast-open]")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"workspace\"]')?.dataset.projectId==={json.dumps(clone_id)};",
        "clone opened from duplicate toast",
    )
    clone_canvas = mygo_call(automation, "Projects.GetCanvas", clone_id)
    assert len(clone_canvas["nodes"]) == 1, clone_canvas
    clone_text_node = str(clone_canvas["nodes"][0]["node"]["id"])
    assert mygo_call(automation, "Nodes.GetNode", clone_text_node)["text_body"] == "主片分镜初稿"
    _edit_canvas_text(automation, clone_text_node, "副本修订稿")
    assert mygo_call(automation, "Nodes.GetNode", source_text_node)["text_body"] == "主片分镜初稿"

    back_to_projects(automation)
    click(automation, f"[data-testid=project-card-more-{clone_id}]")
    wait_selector(automation, "[data-testid=project-card-menu]", "clone card menu", visible=True)
    click(automation, "[data-testid=project-context-delete]")
    wait_selector(automation, "[data-testid=delete-project-dialog]", "delete clone dialog", visible=True)
    click(automation, "[data-testid=delete-project-confirm]")
    wait_selector(automation, "[data-testid=delete-project-dialog]", "delete clone dialog closed", absent=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"project-card-{clone_id}\"]');",
        "deleted clone removed from home",
    )

    open_project(automation, project_id)
    wait_for_saved(automation)
    assert automation.eval("return document.querySelectorAll('.react-flow__node').length;") == 1
    assert mygo_call(automation, "Nodes.GetNode", source_text_node)["text_body"] == "主片分镜初稿"
    assert_viewport(read_viewport(automation), target_viewport, "reopened source viewport")
    ctx.capture_screenshot(automation)
    flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")
    return project_id, source_text_node, clone_id, target_viewport


def _run_restart(
    automation: Automation,
    _window: int,
    _pid: int,
    state: tuple[str, str, str, tuple[float, float, float]],
    _temp_path: Path,
    _env: dict[str, str],
) -> None:
    project_id, source_text_node, clone_id, target_viewport = state
    wait_selector(automation, f'[data-testid="project-card-{project_id}"]', "restarted source project card")
    assert not automation.eval(f"return !!document.querySelector('[data-testid=\"project-card-{clone_id}\"]');")
    open_project(automation, project_id)
    wait_for_saved(automation)
    assert mygo_call(automation, "Nodes.GetNode", source_text_node)["text_body"] == "主片分镜初稿"
    assert_viewport(read_viewport(automation), target_viewport, "viewport after restart")
    automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    """运行域 1（托盘隐藏恢复、跨项目复制数据隔离与视口跨重启持久化）双进程 E2E"""
    run_two_phase_suite(
        ctx,
        lambda a, w, p, t, e: _run_first(a, w, p, t, e, ctx),
        _run_restart,
    )
