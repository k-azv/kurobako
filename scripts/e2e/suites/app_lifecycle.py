"""领域套件 1：单实例锁、退出落盘屏障、托盘隐藏恢复、项目首页搜索/重命名与视口持久化"""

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
    press_escape,
    press_key,
    read_viewport,
    real_click,
    replace_editor_text,
    set_input,
    wait_dialog_settled,
    wait_for_saved,
    wait_selector,
)
from e2e.harness import (
    AppSession,
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    require_short_unix_socket,
    restore_from_tray,
    run_two_phase_suite,
    start_app,
    stop_process,
    wait_for,
    wait_for_exit,
    window_visible,
    with_pdeathsig,
)
from e2e.i18n_checks import wait_card_id_by_title, wait_card_titles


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
        time.sleep(0.05)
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
        const tasks = await window.mygo.call('Generation.ListProjectTasks', project.id);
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
        const missingTaskRejected = await checkErr('Generation.GetTask', ['missing-task'], '"code":"task_not_found"');
        const submitRejected = await checkErr('Nodes.SubmitNodeTask', [canvasNode.node.id], '');
        return {project:project.id,node:node.id,canvasNode:canvas.nodes[0].node.id,projectRead:projectRead.id,taskCount:tasks.length,missingTaskRejected,submitRejected};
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
        second = subprocess.Popen(
            with_pdeathsig([str(app)]), cwd=app.parent, env=second_env, stdout=second_log, stderr=subprocess.STDOUT, start_new_session=True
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
            time.sleep(min(0.01, remaining))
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
        process = subprocess.Popen(
            with_pdeathsig([str(app)]), cwd=app.parent, env=fail_env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True
        )
        try:
            deadline = time.monotonic() + 20.0
            while process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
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


# --- 领域套件 1：项目首页、HUD、画布视口与托盘隐藏恢复 ---

def _verify_task_popover(automation: Automation) -> None:
    layout = automation.eval(
        "const p=document.querySelector('[data-testid=\"project-hud\"]').getBoundingClientRect(),"
        "t=document.querySelector('[data-testid=\"task-list-trigger\"]').getBoundingClientRect(),"
        "s=getComputedStyle(document.querySelector('[data-testid=\"project-hud\"]'));"
        "return {projectTop:p.top,projectLeft:p.left,paddingTop:s.paddingTop,paddingLeft:s.paddingLeft,taskRight:t.right,viewportWidth:innerWidth};"
    )
    assert abs(layout["projectTop"] - 16) < 2, layout
    assert abs(layout["projectLeft"] - 18) < 2, layout
    assert abs(layout["taskRight"] - (layout["viewportWidth"] - 18)) < 2, layout
    assert layout["paddingTop"] == "6px" and layout["paddingLeft"] == "14px", layout
    wait_selector(automation, '[data-testid="task-summary-idle"]', "task summary idle")
    click(automation, '[data-testid="task-list-trigger"]')
    wait_for(
        automation,
        "const pop=document.querySelector('[data-testid=\"task-list-popover\"]');"
        "return !!pop&&pop.textContent.includes('暂无任务记录')&&!pop.textContent.includes('生成任务列表将在下一阶段接入')&&pop.getBoundingClientRect().width>0;",
        "task list empty popover",
    )
    click(automation, '[data-testid="task-list-trigger"]')
    wait_selector(automation, '[data-testid="task-list-popover"]', "task list popover close", absent=True)


def _verify_concurrent_saves(automation: Automation, project_id: str, name: str) -> None:
    automation.eval(
        "const h=window.webkit.messageHandlers.mygo,orig=h.postMessage;"
        "window.e2eSave={handler:h,original:orig,releases:[],calls:[]};"
        "h.postMessage=msg=>{const p=JSON.parse(msg.slice(msg.indexOf('{')));"
        "if(p.m==='Projects.RenameProject'){window.e2eSave.calls.push(p.a[1]);window.e2eSave.releases.push(()=>orig.call(h,msg));return;}"
        "return orig.call(h,msg);};return true;"
    )
    first, latest = f"{name} 保存中", f"{name} 最新输入"
    try:
        set_input(automation, "project-name", first, follow_up="window.e2eSave.first=window.kurobakoFlushPending();")
        wait_for(automation, "return window.e2eSave.releases.length===1;", "held rename response")
        set_input(automation, "project-name", latest)
        automation.eval("window.e2eSave.releases.shift()();return true;")
        wait_for(automation, "return window.e2eSave.releases.length===1;", "latest rename request")
        assert automation.eval("return document.querySelector('[data-testid=\"project-name\"]').value;") == latest
        automation.eval(
            "window.e2eSave.concurrent=Promise.all([window.e2eSave.first,window.kurobakoFlushPending(),window.kurobakoFlushPending()])"
            ".then(()=>{window.e2eSave.done=true;});window.e2eSave.releases.shift()();return true;"
        )
        wait_for(automation, "return window.e2eSave.done===true;", "concurrent flush completion")
        wait_for_saved(automation)
        assert mygo_call(automation, "Projects.GetProject", project_id)["name"] == latest
        assert automation.eval("return window.e2eSave.calls;") == [first, latest]
    finally:
        automation.eval(
            "window.e2eSave.handler.postMessage=window.e2eSave.original;"
            "window.e2eSave.releases.forEach(r=>r());delete window.e2eSave;return true;"
        )


def _verify_save_retry(automation: Automation, project_id: str, name: str) -> None:
    set_input(automation, "project-name", "", follow_up="el.blur();")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"save-status\"]')?.dataset.state==='error'&&!!document.querySelector('[data-testid=\"retry-save\"]');",
        "save error with retry",
    )
    retried = f"{name} 重试成功"
    set_input(automation, "project-name", retried, follow_up="document.querySelector('[data-testid=\"retry-save\"]').click();")
    wait_for_saved(automation)
    assert mygo_call(automation, "Projects.GetProject", project_id)["name"] == retried


def _verify_canvas_wheel(automation: Automation, project_id: str) -> None:
    def wheel(**options: Any) -> bool:
        return bool(
            automation.eval(
                "return document.querySelector('.react-flow__pane').dispatchEvent("
                f"new WheelEvent('wheel',{json.dumps({'bubbles': True, 'cancelable': True, **options})}));"
            )
        )

    for dx, dy, label, opts in (
        (-40, 0, "Shift wheel horizontal", {"shiftKey": True, "deltaX": 80}),
        (40, 0, "Shift wheel vertical", {"shiftKey": True, "deltaY": -80}),
        (0, 30, "plain wheel pan", {"deltaY": -60}),
        (-20, -30, "two-axis wheel pan", {"deltaX": 40, "deltaY": 60}),
    ):
        x, y, zoom = read_viewport(automation)
        expected = (x + dx, y + dy, zoom)
        assert wheel(**opts) is False, f"{label} was not consumed"
        rendered = automation.eval(
            "const m=new DOMMatrix(getComputedStyle(document.querySelector('.react-flow__viewport')).transform);return [m.e,m.f,m.a];"
        )
        assert_viewport(tuple(rendered), expected, label)
        assert_viewport(read_viewport(automation), expected, f"{label} in Workspace")
        wait_for_saved(automation)
        vp = mygo_call(automation, "Projects.GetProject", project_id)["viewport"]
        assert_viewport((vp["x"], vp["y"], vp["zoom"]), expected, f"{label} persisted")

    _, _, zoom = read_viewport(automation)
    assert wheel(ctrlKey=True, deltaY=-40) is False
    wait_for(automation, "return true;", "Ctrl wheel zoom", condition=lambda: read_viewport(automation)[2] > zoom)
    wait_for_saved(automation)


def _verify_zoom_controls(automation: Automation) -> None:
    before = read_viewport(automation)
    click(automation, '[data-testid="zoom-out"]')
    wait_for(automation, f"return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)<{before[2] - 0.02};", "zoom out")
    wait_for_saved(automation)
    click(automation, '[data-testid="zoom-level"]')
    wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;", "zoom reset")
    wait_for_saved(automation)
    assert automation.eval("return document.querySelector('[data-testid=\"zoom-level\"]').textContent.trim();") == "100%"
    click(automation, '[data-testid="zoom-in"]')
    wait_for(automation, "return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)>1.1;", "zoom in")
    wait_for_saved(automation)
    placement = automation.eval(
        "const r=document.querySelector('[data-testid=\"canvas-view-controls\"]').getBoundingClientRect();"
        "return {left:r.left,right:r.right,bottom:r.bottom,height:innerHeight,width:innerWidth};"
    )
    assert abs((placement["left"] + placement["right"]) / 2 - placement["width"] / 2) < 2 and placement["bottom"] > placement["height"] - 120, placement
    fit_before = read_viewport(automation)
    click(automation, '[data-testid="zoom-fit"]')
    time.sleep(0.35)
    assert_viewport(read_viewport(automation), fit_before, "fit view on empty canvas")
    click(automation, '[data-testid="zoom-level"]')
    wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;", "zoom reset after fit")
    wait_for_saved(automation)


def _verify_project_card_menu(automation: Automation, project_id: str, name: str) -> str:
    card_sel, open_sel = f'[data-testid="project-card-{project_id}"]', f'[data-testid="open-project-{project_id}"]'
    title_sel = f'{card_sel} [data-testid="project-card-title"]'
    open_tid, input_tid = f"open-project-{project_id}", f"rename-project-input-{project_id}"
    pointer = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)}),b=c.getBoundingClientRect(),"
        "x=b.left+b.width/2,y=b.top+b.height/2,t=document.elementFromPoint(x,y);"
        "if(!t||!c.contains(t))throw new Error('contextmenu target obscured');"
        "const ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:x,clientY:y});"
        "return {dispatched:t.dispatchEvent(ev),prevented:ev.defaultPrevented};"
    )
    assert pointer == {"dispatched": False, "prevented": True}, pointer
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-card-menu]')&&document.activeElement?.getAttribute('data-testid')==='project-context-open';",
        "project card menu pointer focus",
    )
    press_escape(automation)
    wait_selector(automation, "[data-testid=project-card-menu]", "project card menu close", absent=True)
    wait_for(automation, f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(open_tid)};", "project card focus restore")

    automation.eval(
        f"const o=document.querySelector({json.dumps(open_sel)});o.focus();"
        "o.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true}));return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-card-menu]')&&document.activeElement?.getAttribute('data-testid')==='project-context-open';",
        "project card menu keyboard focus",
    )
    geo = automation.eval(
        f"const p=document.querySelector('[data-testid=project-card-menu]').getBoundingClientRect(),"
        f"c=document.querySelector({json.dumps(card_sel)}).getBoundingClientRect();"
        "return {pL:p.left,pT:p.top,pR:p.right,pB:p.bottom,cL:c.left,cB:c.bottom,vw:innerWidth,vh:innerHeight};"
    )
    assert abs(geo["pL"] - geo["cL"]) < 2 and geo["pT"] >= geo["cB"] and geo["pR"] <= geo["vw"] and geo["pB"] <= geo["vh"], geo
    automation.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='project-context-pin';", "menu pin focus")
    automation.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='project-context-rename';", "menu rename focus")
    automation.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));return true;")
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(input_tid)}&&!document.querySelector('[data-testid=project-card-menu]');",
        "menu rename handoff",
    )
    set_input(automation, input_tid, f"{name} 已取消")
    press_escape(automation)
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"{input_tid}\"]')&&document.querySelector({json.dumps(title_sel)})?.textContent.trim()==={json.dumps(name)};",
        "menu rename cancel",
    )
    assert mygo_call(automation, "Projects.GetProject", project_id)["name"] == name

    automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)}),b=c.getBoundingClientRect();"
        "c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:b.left+b.width/2,clientY:b.top+b.height/2}));return true;"
    )
    wait_selector(automation, "[data-testid=project-card-menu]", "project card menu reopen")
    click(automation, "[data-testid=project-context-rename]")
    wait_for(automation, f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(input_tid)};", "menu rename input")
    native = automation.eval(
        f"const i=document.querySelector('[data-testid=\"{input_tid}\"]'),b=i.getBoundingClientRect();"
        "const ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:b.left+4,clientY:b.top+b.height/2});"
        "return {dispatched:i.dispatchEvent(ev),prevented:ev.defaultPrevented,menu:!!document.querySelector('[data-testid=project-card-menu]')};"
    )
    assert native == {"dispatched": True, "prevented": False, "menu": False}, native
    menu_renamed = f"{name} 菜单重命名"
    set_input(automation, input_tid, menu_renamed, follow_up="el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"{input_tid}\"]')&&document.querySelector({json.dumps(title_sel)})?.textContent.trim()==={json.dumps(menu_renamed)};",
        "menu rename commit",
    )
    return menu_renamed


def _verify_project_card_open_guard(automation: Automation, project_id: str) -> None:
    card_sel = f'[data-testid="project-card-{project_id}"]'
    automation.eval(
        "const h=window.webkit.messageHandlers.mygo,orig=h.postMessage;window.e2eOpen={handler:h,original:orig,calls:[],releases:[]};"
        "h.postMessage=msg=>{const p=JSON.parse(msg.slice(msg.indexOf('{')));if(p.m==='Projects.GetProject'){"
        "window.e2eOpen.calls.push(p.a[0]);window.e2eOpen.releases.push(()=>orig.call(h,msg));return;}return orig.call(h,msg);};return true;"
    )
    try:
        for _ in range(2):
            automation.eval(
                f"const c=document.querySelector({json.dumps(card_sel)}),b=c.getBoundingClientRect();"
                "c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:b.left+b.width/2,clientY:b.top+b.height/2}));return true;"
            )
            wait_selector(automation, "[data-testid=project-card-menu]", "project card open menu")
            click(automation, "[data-testid=project-context-open]")
            wait_for(automation, f"return window.e2eOpen.calls.length===1&&document.querySelector({json.dumps(card_sel)}).getAttribute('aria-busy')==='true';", "opening guard")
        assert automation.eval("return window.e2eOpen.calls;") == [project_id]
        automation.eval("window.e2eOpen.releases.shift()();return true;")
        wait_selector(automation, '[data-testid="workspace"]', "guarded open workspace")
        wait_for_saved(automation)
    finally:
        automation.eval(
            "window.e2eOpen.handler.postMessage=window.e2eOpen.original;"
            "window.e2eOpen.releases.forEach(r=>r());delete window.e2eOpen;return true;"
        )


def _verify_home_search(automation: Automation, alpha_id: str, alpha_name: str, stamp: str) -> tuple[str, str]:
    beta_name = f"Beta 站台 {stamp}"
    create_project(automation, beta_name)
    back_to_projects(automation)
    titles = lambda: automation.eval("return [...document.querySelectorAll('[data-testid=\"project-list\"] [data-project-card] [data-testid=\"project-card-title\"]')].map(e=>e.textContent.trim());")
    assert sorted(titles()) == sorted([alpha_name, beta_name]), titles()

    set_input(automation, "project-search-input", "alpha")
    wait_for(automation, f"return [...document.querySelectorAll('[data-testid=\"project-card-title\"]')].map(e=>e.textContent.trim()).join('|')==={json.dumps(alpha_name)};", "case-insensitive search")
    wait_selector(automation, "[data-testid=project-search-clear]", "search clear button")
    click(automation, "[data-testid=project-search-clear]")
    wait_for(automation, "return document.querySelectorAll('[data-testid=\"project-list\"] [data-project-card]').length===2;", "search cleared")

    set_input(automation, "project-search-input", f"missing-{stamp}")
    wait_for(
        automation,
        "const e=document.querySelector('[data-testid=project-filter-empty]');return !!e&&e.textContent.includes('没有匹配的项目')&&e.textContent.includes('清空搜索');",
        "filter empty state",
    )
    click(automation, "[data-testid=project-filter-empty] button")
    wait_for(automation, "return document.querySelectorAll('[data-testid=\"project-list\"] [data-project-card]').length===2;", "filter empty cleared")

    search_term = f"persist-{stamp}"
    persistent_name = f"Persist-{stamp} 新镜头"
    set_input(automation, "project-search-input", search_term)
    persistent_id = create_project(automation, persistent_name)
    back_to_projects(automation)
    wait_for(automation, f"return document.querySelector('[data-testid=project-search-input]')?.value==={json.dumps(search_term)};", "search persistence")
    wait_for(automation, f"return [...document.querySelectorAll('[data-testid=\"project-card-title\"]')].some(e=>e.textContent.trim()==={json.dumps(persistent_name)});", "filtered new project")

    renamed = f"Renamed-{stamp} 新镜头"
    click(automation, f"[data-testid=project-card-more-{persistent_id}]")
    wait_selector(automation, "[data-testid=project-card-menu]", "persistent rename menu")
    click(automation, "[data-testid=project-context-rename]")
    wait_selector(automation, f"[data-testid=rename-project-input-{persistent_id}]", "persistent rename input")
    set_input(
        automation,
        f"rename-project-input-{persistent_id}",
        renamed,
        follow_up="el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));",
    )
    wait_selector(automation, "[data-testid=project-filter-empty]", "renamed exits search")
    wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='project-search-input';", "rename focus return to search")
    click(automation, "[data-testid=project-filter-empty] button")
    wait_for(automation, f"return [...document.querySelectorAll('[data-testid=\"project-card-title\"]')].some(e=>e.textContent.trim()==={json.dumps(renamed)});", "renamed project visible")
    assert mygo_call(automation, "Projects.GetProject", alpha_id)["name"] == alpha_name
    return persistent_id, renamed


def _run_first(automation: Automation, _window: int, pid: int, _temp_path: Path, _env: dict[str, str], ctx: SuiteContext) -> tuple[Any, ...]:
    stamp = time.strftime("%H%M%S")
    project_name = f"Alpha 项目 {stamp}"
    project_id = create_project(automation, project_name)
    initial = read_viewport(automation)
    assert_viewport(initial, (0.0, 0.0, 1.0), "initial viewport")
    _verify_task_popover(automation)

    set_input(automation, "project-name", f"{project_name} 已重命名", follow_up="el.blur();")
    wait_for_saved(automation)
    _verify_concurrent_saves(automation, project_id, project_name)
    _verify_save_retry(automation, project_id, project_name)
    _verify_canvas_wheel(automation, project_id)

    pan_canvas(automation, 160, 90)
    wait_for(automation, "const w=document.querySelector('[data-testid=\"workspace\"]');return Math.abs(Number(w.dataset.viewportX))>100&&Math.abs(Number(w.dataset.viewportY))>50;", "canvas pan")
    click(automation, '[data-testid="zoom-in"]')
    wait_for(automation, "return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)>1.1;", "canvas zoom")
    wait_for_saved(automation)
    assert read_viewport(automation) != initial
    _verify_zoom_controls(automation)

    renamed = f"{project_name} 绑定更新"
    mygo_call(automation, "Projects.RenameProject", project_id, renamed)
    wait_for(automation, f"return document.querySelector('[data-testid=\"project-name\"]').value==={json.dumps(renamed)};", "resourceChanged name sync")
    saved_viewport = (235.0, -87.0, 1.4)
    mygo_call(automation, "Projects.UpdateViewport", project_id, {"x": 235, "y": -87, "zoom": 1.4})
    wait_for(automation, "return true;", "resourceChanged viewport sync", condition=lambda: all(abs(a - b) < 0.01 for a, b in zip(read_viewport(automation), saved_viewport)))
    wait_for(automation, "return document.querySelector('.react-flow__viewport').style.transform==='translate(235px, -87px) scale(1.4)';", "ReactFlow viewport sync")
    wait_for_saved(automation)

    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(automation, "return false;", "window hide", condition=lambda: window_visible(automation) is False)
    assert automation.call("windows")["windows"], "window disappeared instead of hiding"
    restore_from_tray(pid, automation)
    wait_for(automation, "return true;", "window restore", condition=lambda: window_visible(automation) is True)

    back_to_projects(automation)
    card_info = automation.eval(
        f"const c=document.querySelector('[data-testid=\"project-card-{project_id}\"]'),cv=c.querySelector('[data-testid=\"project-card-cover\"]'),r=cv?.getBoundingClientRect();"
        "return {cards:document.querySelectorAll('[data-testid=\"project-list\"] [data-project-card]').length,"
        "cover:!cv?null:{placeholder:cv.dataset.placeholder==='true',ratio:r.height?r.width/r.height:0},"
        "counts:c.querySelector('[data-testid=\"project-card-counts\"]')?.textContent.trim()??'',"
        "updated:c.querySelector('[data-testid=\"project-card-updated\"]')?.textContent.trim()??''};"
    )
    assert card_info["cards"] >= 1 and card_info["cover"] and card_info["cover"]["placeholder"], card_info
    assert abs(card_info["cover"]["ratio"] - 16 / 9) < 0.03 and card_info["counts"].endswith("节点 · 0 素材"), card_info
    assert card_info["updated"].startswith("编辑于 "), card_info
    updated_hit = automation.eval(
        f"const u=document.querySelector('[data-testid=\"project-card-{project_id}\"] [data-testid=\"project-card-updated\"]');"
        "const r=u.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);"
        "const evOpts={bubbles:true,cancelable:true,view:window,clientX:r.left+r.width/2,clientY:r.top+r.height/2,pointerType:'mouse'};"
        "u.dispatchEvent(new PointerEvent('pointerover',evOpts));"
        "u.dispatchEvent(new MouseEvent('mouseover',evOpts));"
        "u.dispatchEvent(new PointerEvent('pointerenter',{...evOpts,bubbles:false}));"
        "u.dispatchEvent(new MouseEvent('mouseenter',{...evOpts,bubbles:false}));"
        "u.dispatchEvent(new PointerEvent('pointermove',evOpts));"
        "u.dispatchEvent(new MouseEvent('mousemove',evOpts));"
        "return {testid:hit?.getAttribute('data-testid')??''};"
    )
    assert updated_hit["testid"] == "project-card-updated", updated_hit
    wait_for(
        automation,
        "const t=document.querySelector('.ui-tooltip-popup');return Boolean(t&&t.textContent.trim().length>0);",
        "project card updated tooltip",
        timeout=5.0,
    )
    updated_title = automation.eval("return document.querySelector('.ui-tooltip-popup')?.textContent??'';")
    automation.eval(
        f"const u=document.querySelector('[data-testid=\"project-card-{project_id}\"] [data-testid=\"project-card-updated\"]');"
        "const evOpts={bubbles:true,cancelable:true,view:window,pointerType:'mouse'};"
        "u?.dispatchEvent(new PointerEvent('pointerout',evOpts));"
        "u?.dispatchEvent(new MouseEvent('mouseout',evOpts));"
        "u?.dispatchEvent(new PointerEvent('pointerleave',{...evOpts,bubbles:false}));"
        "u?.dispatchEvent(new MouseEvent('mouseleave',{...evOpts,bubbles:false}));return true;"
    )
    updated_title_lines = [line.strip() for line in updated_title.splitlines() if line.strip()]
    assert len(updated_title_lines) == 2, updated_title
    for line, prefix in zip(updated_title_lines, ("更新于 ", "创建于 ")):
        assert line.startswith(prefix) and any(ch.isdigit() for ch in line[len(prefix):]), updated_title

    renamed = _verify_project_card_menu(automation, project_id, renamed)
    card_renamed = f"{renamed} 卡片重命名"
    press_key(automation, f'[data-testid="open-project-{project_id}"]', "F2", code="F2", focus=True)
    wait_selector(automation, f'[data-testid="rename-project-input-{project_id}"]', "inline project rename input")
    set_input(
        automation,
        f"rename-project-input-{project_id}",
        card_renamed,
        follow_up="await new Promise(r=>requestAnimationFrame(r));el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));",
    )
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"rename-project-input-{project_id}\"]')&&"
        f"document.querySelector('[data-testid=\"project-card-{project_id}\"] [data-testid=\"project-card-title\"]')?.textContent.trim()==={json.dumps(card_renamed)};",
        "inline project rename",
    )
    assert not automation.eval("return !!document.querySelector('[data-testid=workspace]');"), "inline rename entered canvas"
    assert mygo_call(automation, "Projects.GetProject", project_id)["name"] == card_renamed
    renamed = card_renamed

    _verify_project_card_open_guard(automation, project_id)
    back_to_projects(automation)

    home_layout = automation.eval(
        f"const b=document.querySelector('[data-testid=new-project-button]').getBoundingClientRect(),"
        f"c=document.querySelector('[data-testid=\"project-card-{project_id}\"]').getBoundingClientRect();"
        "return {bw:b.width,bh:b.height,cl:c.left,ct:c.top,vw:innerWidth,vh:innerHeight};"
    )
    assert home_layout["vw"] == 1280 and home_layout["vh"] == 860, home_layout
    assert 34 <= home_layout["bh"] <= 38 and 85 <= home_layout["bw"] <= 105, home_layout
    assert abs(home_layout["cl"] - 28) < 1 and abs(home_layout["ct"] - 88) < 1, home_layout
    hits = automation.eval(
        f"const c=document.querySelector('[data-testid=\"project-card-{project_id}\"]'),b=c.getBoundingClientRect(),cv=c.querySelector('[data-testid=\"project-card-cover\"]').getBoundingClientRect();"
        "return [document.elementFromPoint(cv.left+cv.width/2,cv.top+cv.height/2)?.getAttribute('data-testid')??'',"
        "document.elementFromPoint(b.left+10,b.bottom-10)?.getAttribute('data-testid')??''];"
    )
    assert hits == [f"open-project-{project_id}", f"open-project-{project_id}"], hits

    persistent_id, persistent_name = _verify_home_search(automation, project_id, renamed, stamp)
    ctx.capture_scene(automation, "kurobako-scene-01-projects.png")

    open_project(automation, project_id)
    wait_for_saved(automation)
    assert automation.eval("return document.querySelector('[data-testid=\"project-name\"]').value;") == renamed
    assert_viewport(read_viewport(automation), saved_viewport, "reopened viewport")
    ctx.capture_screenshot(automation)

    pan_canvas(automation, 64, 32)
    wait_for(automation, "return document.querySelector('[data-testid=\"save-status\"]')?.dataset.state==='pending';", "pending viewport before quit")
    pending_viewport = read_viewport(automation)
    assert_viewport(pending_viewport, (saved_viewport[0] + 64, saved_viewport[1] + 32, saved_viewport[2]), "viewport before quit")
    automation.menu("文件", "退出 Kurobako")
    return project_id, renamed, pending_viewport, persistent_id, persistent_name


def _run_restart(automation: Automation, _window: int, _pid: int, state: tuple[Any, ...], _temp_path: Path, _env: dict[str, str]) -> None:
    project_id, renamed, pending_viewport, persistent_id, _persistent_name = state
    wait_selector(automation, "[data-testid=project-search-input]", "restarted search input")
    wait_selector(automation, f'[data-testid="project-card-{persistent_id}"]', "restarted search-created project")
    open_project(automation, project_id)
    wait_for_saved(automation)
    assert automation.eval("return document.querySelector('[data-testid=\"project-name\"]').value;") == renamed
    assert_viewport(read_viewport(automation), pending_viewport, "viewport after restart")
    automation.menu("文件", "退出 Kurobako")


def _wait_toast_message(automation: Automation, needle: str, label: str) -> None:
    wait_selector(automation, "[data-testid=project-duplicate-toast]", label, visible=True)
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=\"project-duplicate-toast\"]')?.textContent??'';"
        f"return t.includes({json.dumps(needle)});",
        label,
    )


def _open_project_card_menu(automation: Automation, project_id: str) -> None:
    click(automation, f"[data-testid=project-card-more-{project_id}]")
    wait_selector(automation, "[data-testid=project-card-menu]", f"project card menu {project_id}", visible=True)


def _pin_project_from_card(automation: Automation, project_id: str, pinned: bool) -> None:
    click(automation, f"[data-testid=project-card-pin-{project_id}]")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"project-card-pin-{project_id}\"]')?.dataset.pinned==="
        f"{json.dumps('true' if pinned else 'false')};",
        f"project pin state {project_id} -> {pinned}",
    )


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


def _run_project_management_first(
    automation: Automation, _window: int, _pid: int, _temp_path: Path, _env: dict[str, str], ctx: SuiteContext
) -> tuple[str, str, str, str, str]:
    stamp = str(time.time_ns())[-6:]
    source_name = f"Zulu 主片 {stamp}"
    ep10_name = f"EP10 场记 {stamp}"
    ep2_name = f"EP2 场记 {stamp}"

    create_project(automation, ep10_name)
    back_to_projects(automation)
    create_project(automation, ep2_name)
    back_to_projects(automation)
    source_id = create_project(automation, source_name)
    created_updated_at = int(mygo_call(automation, "Projects.GetProject", source_id)["updated_at"])
    time.sleep(0.05)
    source_text_node = add_node(automation, "text")
    _edit_canvas_text(automation, source_text_node, "主片分镜初稿")
    edited_updated_at = int(mygo_call(automation, "Projects.GetProject", source_id)["updated_at"])
    assert edited_updated_at > created_updated_at, (created_updated_at, edited_updated_at)

    pan_canvas(automation, 80, 40)
    back_to_projects(automation)
    wait_selector(automation, "[data-testid=project-list]", "project list after content edit")
    wait_card_titles(automation, [source_name, ep2_name, ep10_name], "recently edited ordering after canvas edit")
    persisted = mygo_call(automation, "Projects.GetProject", source_id)
    assert persisted["viewport"]["x"] > 1, persisted["viewport"]
    assert int(persisted["updated_at"]) == edited_updated_at, persisted

    _pin_project_from_card(automation, source_id, True)
    wait_selector(automation, "[data-testid=project-section-pinned]", "pinned section", visible=True)
    wait_card_titles(automation, [source_name], "pinned cards after pin", section="pinned")
    wait_card_titles(automation, [ep2_name, ep10_name], "unpinned cards after pin", section="unpinned")
    assert int(mygo_call(automation, "Projects.GetProject", source_id)["updated_at"]) == edited_updated_at

    click(automation, "[data-testid=project-sort-trigger]")
    wait_selector(automation, "[data-testid=project-sort-popup]", "sort popup", visible=True)
    wait_selector(automation, "[data-testid=project-sort-option-name]", "sort option name", visible=True)
    wait_dialog_settled(automation, "[data-testid=project-sort-popup]", "sort popup settled")
    ctx.capture_visual(automation, "project-management-01-pinned-sort.png")
    real_click(automation, "[data-testid=project-sort-option-updated]")
    wait_for(
        automation,
        "const p=document.querySelector('[data-testid=project-sort-popup]');return !p||p.getBoundingClientRect().width===0;",
        "sort popup closed",
    )

    _open_project_card_menu(automation, source_id)
    wait_dialog_settled(automation, "[data-testid=project-card-menu]", "project card menu settled")
    ctx.capture_visual(automation, "project-management-02-card-menu.png")
    click(automation, "[data-testid=project-context-duplicate]")
    clone_name = f"{source_name} 副本"
    clone_id = wait_card_id_by_title(automation, clone_name, "first duplicate clone card")
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(f'open-project-{clone_id}')};",
        "first duplicate clone focus",
    )
    _wait_toast_message(automation, clone_name, "first duplicate toast")
    clone = mygo_call(automation, "Projects.GetProject", clone_id)
    assert not clone.get("pinned_at"), clone
    wait_card_titles(automation, [source_name], "pinned cards after first duplicate", section="pinned")
    wait_card_titles(
        automation, [clone_name, ep2_name, ep10_name], "unpinned cards after first duplicate", section="unpinned"
    )

    _pin_project_from_card(automation, clone_id, True)
    wait_card_titles(automation, [clone_name, source_name], "pinned cards after pinning clone", section="pinned")
    wait_card_titles(automation, [ep2_name, ep10_name], "unpinned cards after pinning clone", section="unpinned")

    _open_project_card_menu(automation, source_id)
    click(automation, "[data-testid=project-context-duplicate]")
    second_clone_name = f"{source_name} 副本 2"
    second_clone_id = wait_card_id_by_title(automation, second_clone_name, "cross-pinned deduplicated clone card")
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(f'open-project-{second_clone_id}')};",
        "second duplicate clone focus",
    )
    _wait_toast_message(automation, second_clone_name, "second duplicate toast")
    second_clone = mygo_call(automation, "Projects.GetProject", second_clone_id)
    assert not second_clone.get("pinned_at"), second_clone
    wait_card_titles(
        automation, [second_clone_name, ep2_name, ep10_name], "unpinned cards after second duplicate", section="unpinned"
    )
    ctx.capture_visual(automation, "project-management-04-duplicate-toast.png")
    assert automation.eval(
        "return (document.querySelector('[data-testid=project-duplicate-toast-open]')?.textContent??'').trim();"
    ) == "打开"
    click(automation, "[data-testid=project-duplicate-toast-open]")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"workspace\"]')?.dataset.projectId==={json.dumps(second_clone_id)};",
        "clone opened from duplicate toast",
    )
    wait_selector(automation, "[data-testid=project-duplicate-toast]", "duplicate toast closed on open", absent=True)

    clone_canvas = mygo_call(automation, "Projects.GetCanvas", second_clone_id)
    assert len(clone_canvas["nodes"]) == 1, clone_canvas
    clone_text_node = str(clone_canvas["nodes"][0]["node"]["id"])
    assert mygo_call(automation, "Nodes.GetNode", clone_text_node)["text_body"] == "主片分镜初稿"
    _edit_canvas_text(automation, clone_text_node, "副本修订稿")
    assert mygo_call(automation, "Nodes.GetNode", source_text_node)["text_body"] == "主片分镜初稿"
    back_to_projects(automation)
    wait_selector(automation, "[data-testid=project-list]", "project list after clone edit")
    wait_card_titles(
        automation,
        [second_clone_name, ep2_name, ep10_name],
        "unpinned cards after clone edit",
        section="unpinned",
    )

    _open_project_card_menu(automation, second_clone_id)
    click(automation, "[data-testid=project-context-delete]")
    wait_selector(automation, "[data-testid=delete-project-dialog]", "delete clone dialog", visible=True)
    assert second_clone_name in automation.eval(
        "return document.querySelector('[data-testid=delete-project-dialog]')?.textContent??'';"
    )
    wait_dialog_settled(automation, "[data-testid=delete-project-dialog]", "delete clone dialog settled")
    ctx.capture_visual(automation, "project-management-03-delete-dialog.png")
    click(automation, "[data-testid=delete-project-confirm]")
    wait_selector(automation, "[data-testid=delete-project-dialog]", "delete clone dialog closed", absent=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"project-card-{second_clone_id}\"]');",
        "deleted clone removed from home",
    )

    open_project(automation, source_id)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"workspace\"]')?.dataset.projectId==={json.dumps(source_id)};",
        "source project opened cleanly after clone deletion",
    )
    assert automation.eval("return document.querySelectorAll('.react-flow__node').length;") == 1
    assert mygo_call(automation, "Nodes.GetNode", source_text_node)["text_body"] == "主片分镜初稿"
    wait_for_saved(automation)
    back_to_projects(automation)

    _pin_project_from_card(automation, source_id, False)
    assert not mygo_call(automation, "Projects.GetProject", source_id).get("pinned_at")
    assert int(mygo_call(automation, "Projects.GetProject", source_id)["updated_at"]) == edited_updated_at
    wait_card_titles(automation, [clone_name], "pinned cards after unpinning source", section="pinned")
    _pin_project_from_card(automation, clone_id, False)
    wait_selector(automation, "[data-testid=project-section-pinned]", "pinned section hidden", absent=True)
    wait_selector(automation, "[data-testid=project-section-all-heading]", "all heading hidden", absent=True)
    wait_card_titles(automation, [clone_name, source_name, ep2_name, ep10_name], "updated ordering after unpin")

    click(automation, "[data-testid=project-sort-trigger]")
    wait_selector(automation, "[data-testid=project-sort-popup]", "sort popup reopen", visible=True)
    real_click(automation, "[data-testid=project-sort-option-name]")
    wait_for(
        automation,
        "const p=document.querySelector('[data-testid=project-sort-popup]');return !p||p.getBoundingClientRect().width===0;",
        "sort popup closed after select",
    )
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"project-sort-trigger\"]')?.textContent.trim()==='名称';",
        "sort trigger shows name sort",
    )
    wait_card_titles(automation, [ep2_name, ep10_name, source_name, clone_name], "natural name sorting")

    set_input(automation, "project-search-input", "Zulu")
    wait_for(
        automation,
        f"const got=[...document.querySelectorAll({json.dumps('[data-testid=\"project-list\"] [data-project-card] [data-testid=\"project-card-title\"]')})].map(e=>e.textContent.trim());"
        f"return got.length===2&&got.includes({json.dumps(source_name)})&&got.includes({json.dumps(clone_name)});",
        "search filter applied before restart",
    )
    assert automation.eval("return localStorage.getItem('kurobako.projectSortMode');") == "name"
    automation.menu("文件", "退出 Kurobako")
    return source_name, clone_name, ep2_name, ep10_name, source_id


def _run_project_management_restart(
    automation: Automation,
    _window: int,
    _pid: int,
    state: tuple[str, str, str, str, str],
    _temp_path: Path,
    _env: dict[str, str],
) -> None:
    source_name, clone_name, ep2_name, ep10_name, source_id = state
    wait_selector(automation, "[data-testid=project-list]", "restarted project list")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"project-search-input\"]')?.value==='';",
        "search query cleared after restart",
    )
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"project-sort-trigger\"]')?.textContent.trim()==='名称';",
        "sort preference persisted after restart",
    )
    wait_card_titles(automation, [ep2_name, ep10_name, source_name, clone_name], "name sort persisted after restart")
    assert automation.eval("return !document.querySelector('[data-testid=project-section-pinned]');")
    assert automation.eval("return localStorage.getItem('kurobako.projectSortMode');") == "name"
    assert mygo_call(automation, "Projects.GetProject", source_id)["id"] == source_id
    automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    """运行域 1（项目首页、HUD、视口持久化、托盘隐藏恢复、退出落盘与跨功能项目管理闭环）双进程 E2E"""
    run_two_phase_suite(
        ctx,
        lambda a, w, p, t, e: _run_first(a, w, p, t, e, ctx),
        _run_restart,
    )
    run_two_phase_suite(
        ctx,
        lambda a, w, p, t, e: _run_project_management_first(a, w, p, t, e, ctx),
        _run_project_management_restart,
    )
